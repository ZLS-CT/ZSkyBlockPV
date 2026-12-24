/*
    * All of this is a 1:1 copy of SBPV's client, session handling included.
    * 0 data is stored, sent, or accessed outside of what is sent to the SBPV API, of which I have no control over.
    * Data sent to the SBPV API includes the username and a randomized serverID used to verify that the account used is real.
    *
    * If you use SBPV, you have already used this code.
    *
    * Credit to Meowdding for the original implementation
    * Proofs:
    * https://github.com/meowdding/skyblock-pv/blob/master/src/main/kotlin/me/owdding/skyblockpv/api/PvAPI.kt
    * https://github.com/meowdding/skyblock-pv/blob/master/src/main/kotlin/me/owdding/skyblockpv/api/CachedApi.kt
    * https://github.com/meowdding/skyblock-pv/blob/master/src/main/kotlin/me/owdding/skyblockpv/api/CachedApis.kt
*/

import { fetch } from "../ZRequest/fetch"
import { gameVersionString, isModLoaded, getInstalledModVersion, StartDelayedCallback, _ChatDebug, ChatDebug } from "../ZCore"

const apiRoot = "https://skyblock-pv.thatgravyboat.tech"
const sbpvModId = "skyblockpv"
const fallbackPvVersion = "1.10.0"
const cacheTime = 5 * 60 * 1000
const timeoutTime = 30 * 1000
const authCooldownMs = 60 * 1000
const maxRetryCount = 3
const retryDelayMs = 1000
const chatPrefix = "§6[§bSkyBlockPV§6] §r"
const debug = false
let retryId = 0

export const AuthenticationState = {
    NOT_ATTEMPTED: "NOT_ATTEMPTED",
    AUTHENTICATING: "AUTHENTICATING",
    FAILED_TO_JOINSERVER: "FAILED_TO_JOINSERVER",
    INVALID_SESSION_TOKEN: "INVALID_SESSION_TOKEN",
    MICROSOFT_RATE_LIMIT: "MICROSOFT_RATE_LIMIT",
    PV_RATE_LIMIT: "PV_RATE_LIMIT",
    REJECTED: "REJECTED",
    SUCCEEDED: "SUCCEEDED",
}
const ChatLog = (...strings) => _ChatDebug(chatPrefix, ...strings)

const formatUuid = (uuid) => {
    const raw = `${uuid}`.trim().toLowerCase()
    const compact = raw.replace(/-/g, "")
    if (!/^[0-9a-f]{32}$/.test(compact)) return raw
    return `${compact.slice(0, 8)}-${compact.slice(8, 12)}-${compact.slice(12, 16)}-${compact.slice(16, 20)}-${compact.slice(20)}`
}

export const gardenPath = (profileUuid) => `/garden/${formatUuid(profileUuid)}`
export const museumPath = (profileUuid) => `/museum/${formatUuid(profileUuid)}`
export const statusPath = (uuid) => `/status/${formatUuid(uuid)}`
export const profilesPath = (uuid) => `/profiles/${formatUuid(uuid)}`
export const playerPath = (uuid) => `/player/${formatUuid(uuid)}`

const isOk = (status) => status >= 200 && status < 300

const runOnMain = (fn) => {
    try {
        Client.scheduleTask(0, fn)
    } catch (e) {
        fn()
    }
}

const safeCall = (callback, ...args) => {
    try {
        callback(...args)
    } catch (e) {
        print(`[ZSkyBlockPV] Callback failed: ${e}\n${e?.stack ?? ""}`)
        if (debug) {
            ChatDebug("Callback failed", e, e?.stack)
        }
    }
}

const sbpvLoaded = () => {
    try {
        return !!isModLoaded(sbpvModId)
    } catch (e) { }
    try {
        return FabricLoader.getInstance().isModLoaded(sbpvModId)
    } catch (e) { }
    return false
}

const pvVersion = () => {
    try {
        const version = getInstalledModVersion(sbpvModId)
        if (version) return version
    } catch (e) { }
    return fallbackPvVersion
}

const userAgent = () => `SkyBlockPV/${pvVersion()}/${gameVersionString}`

class SkyBlockPVBridge {
    constructor() {
        this.available = false
        this.error = null
        if (!sbpvLoaded()) return

        try {
            this.pvApi = Java.class("me.owdding.skyblockpv.api.PvAPI").INSTANCE
            this.Continuation = Java.class("kotlin.coroutines.Continuation")
            this.emptyContext = Java.class("kotlin.coroutines.EmptyCoroutineContext").INSTANCE
            this.suspended = Java.class("kotlin.coroutines.intrinsics.CoroutineSingletons").COROUTINE_SUSPENDED
            this.available = this.pvApi != null
        } catch (e) {
            this.error = e
            this.available = false
            if (debug) {
                ChatDebug("SkyBlockPV is loaded but its PvAPI could not be reached, using the built-in client", e)
            }
        }
    }

    isAuthenticated() {
        try {
            return !!this.pvApi.isAuthenticated()
        } catch (e) {
            return false
        }
    }

    callSuspend(invoke, done) {
        let finished = false
        const finish = (success, value) => {
            if (finished) return
            finished = true
            done(success, value)
        }
        const resume = (result) => {
            if (result?.getClass && `${result.getClass().getName()}` == "kotlin.Result$Failure") {
                finish(false, result.exception)
                return
            }
            finish(true, result)
        }
        const continuation = new this.Continuation({
            getContext: () => this.emptyContext,
            resumeWith: (result) => resume(result),
        })

        let returned
        try {
            returned = invoke(continuation)
        } catch (e) {
            finish(false, e)
            return
        }
        if (returned == null || !this.suspended.equals(returned)) {
            resume(returned)
        }
    }

    authenticate(bypassCache, done) {
        this.callSuspend((continuation) => this.pvApi.authenticate(!!bypassCache, continuation), done)
    }

    fetchPath(path, intent, done) {
        this.callSuspend((continuation) => this.pvApi.get(path, intent, continuation), done)
    }
}

class SkyBlockPVClient {
    constructor() {
        this.key = null
        this.authenticationState = AuthenticationState.NOT_ATTEMPTED
        this.lastAuthTry = 0
        this.authWaiters = null
        this.cache = {}
        this.requests = {}
        this.bridge = new SkyBlockPVBridge()
    }

    failure(error, extra = {}) {
        return {
            error: error,
            state: this.getAuthenticationState(),
            ...extra,
        }
    }

    joinServer() {
        const serverId = `${UUID.randomUUID().toString()}`
        // I don't save this, read top of file
        const session = Client.getMinecraft().user
        Client.getMinecraft().services().sessionService().joinServer(
            session.getProfileId(),
            session.getAccessToken(),
            serverId,
        )
        return { username: `${session.getName()}`, serverId }
    }

    classifyAuthError(e) {
        const message = `${e}`
        if (message.includes("InvalidCredentialsException")) return AuthenticationState.INVALID_SESSION_TOKEN
        if (message.includes("AuthenticationException")) return AuthenticationState.MICROSOFT_RATE_LIMIT
        if (message.includes("429")) return AuthenticationState.PV_RATE_LIMIT
        return AuthenticationState.FAILED_TO_JOINSERVER
    }

    finishAuth(ok, error, state, key = null) {
        runOnMain(() => {
            const waiters = this.authWaiters
            if (!waiters) return
            this.authWaiters = null
            this.authenticationState = state
            if (!this.bridge.available) {
                this.key = ok ? key : null
            }
            if (debug) {
                ChatDebug(`SkyBlockPV authentication ${ok ? "succeeded" : "failed"} (${state})`, error ?? "")
            }

            const result = ok ? { state } : this.failure(error)
            waiters.forEach((callback) => safeCall(callback, ok, result))
        })
    }

    authenticate = (callback = () => { }, bypassCache = false) => {
        if (this.authWaiters) {
            this.authWaiters.push(callback)
            return
        }
        this.authWaiters = [callback]
        this.lastAuthTry = Date.now()
        this.authenticationState = AuthenticationState.AUTHENTICATING

        if (this.bridge.available) {
            new Thread(() => {
                this.bridge.authenticate(bypassCache, (success, value) => {
                    const ok = success && this.bridge.isAuthenticated()
                    if (ok) {
                        this.finishAuth(true, null, AuthenticationState.SUCCEEDED)
                    } else {
                        this.finishAuth(false, success ? new Error("SkyBlockPV failed to authenticate") : value, AuthenticationState.REJECTED)
                    }
                })
            }).start()
            return
        }

        new Thread(() => {
            let session
            try {
                session = this.joinServer()
            } catch (e) {
                this.finishAuth(false, e, this.classifyAuthError(e))
                return
            }

            fetch(`${apiRoot}/authenticate${bypassCache ? "?bypassCache=true" : ""}`, {
                headers: {
                    "User-Agent": userAgent(),
                    "x-minecraft-username": session.username,
                    "x-minecraft-server": session.serverId,
                },
                fullResponse: true,
                timeout: timeoutTime,
            })
                .then((response) => {
                    const status = Number(response.status)
                    const key = isOk(status) ? `${response.body ?? ""}`.trim() : ""
                    if (key.length == 0) {
                        const state = status == 429 ? AuthenticationState.PV_RATE_LIMIT : AuthenticationState.REJECTED
                        this.finishAuth(false, new Error(`SkyBlockPV authentication failed (${status})`), state)
                        return
                    }
                    this.finishAuth(true, null, AuthenticationState.SUCCEEDED, key)
                })
                .catch((e) => this.finishAuth(false, e, this.classifyAuthError(e)))
        }).start()
    }

    ensureAuth(callback, force = false) {
        if (!force && this.isAuthenticated()) {
            callback(true, { state: AuthenticationState.SUCCEEDED })
            return
        }
        if (this.authWaiters) {
            this.authWaiters.push(callback)
            return
        }
        if (!force && this.lastAuthTry > 0 && Date.now() - this.lastAuthTry < authCooldownMs) {
            const seconds = Math.ceil((authCooldownMs - (Date.now() - this.lastAuthTry)) / 1000)
            callback(false, this.failure(new Error(`SkyBlockPV authentication failed, retrying in ${seconds}s`)))
            return
        }
        this.authenticate(callback)
    }

    directGet(path, intent, done, retried) {
        fetch(`${apiRoot}${path}`, {
            headers: {
                "User-Agent": userAgent(),
                "Authorization": this.key,
                "X-Intent": intent ?? "unknown",
            },
            fullResponse: true,
            timeout: timeoutTime,
        })
            .then((response) => {
                const status = Number(response.status)
                if (isOk(status)) {
                    const data = JSON.parse(response.body)
                    const expireIn = parseInt((response.headers || {})["x-backend-expire-in"])
                    done(true, data, Date.now() + (Number.isFinite(expireIn) ? expireIn : cacheTime))
                    return
                }
                if (status == 401 && !retried) {
                    if (debug) {
                        ChatDebug(`Got 401 for ${path}, re-authenticating`)
                    }
                    runOnMain(() => {
                        this.key = null
                        this.ensureAuth((ok, result) => {
                            if (ok) {
                                this.directGet(path, intent, done, true)
                            } else {
                                done(false, result)
                            }
                        }, true)
                    })
                    return
                }
                if (status == 401) {
                    runOnMain(() => {
                        this.key = null
                        this.authenticationState = AuthenticationState.REJECTED
                    })
                }
                done(false, this.failure(new Error(`SkyBlockPV request failed for ${path} (${status})`), { status, body: response.body }))
            })
            .catch((e) => done(false, this.failure(e)))
    }

    bridgeGet(path, intent, done) {
        new Thread(() => {
            this.bridge.fetchPath(path, intent ?? "unknown", (success, value) => {
                if (!success) {
                    done(false, this.failure(value))
                    return
                }
                if (value == null) {
                    done(false, this.failure(new Error(`SkyBlockPV request failed for ${path}`)))
                    return
                }

                let data
                try {
                    data = JSON.parse(`${value.getFirst()}`)
                } catch (e) {
                    done(false, this.failure(e))
                    return
                }

                let expiresAt = Date.now() + cacheTime
                try {
                    expiresAt = Number(value.getSecond().toEpochMilliseconds())
                } catch (e) { }
                done(true, data, expiresAt)
            })
        }).start()
    }

    request(path, intent, callback, neverExpire = false) {
        const now = Date.now()
        const cached = this.cache[path]
        if (cached && cached.expiresAt > now) {
            safeCall(callback, true, cached.data)
            return
        }
        if (cached) {
            delete this.cache[path]
        }

        const pending = this.requests[path]
        if (pending && !pending.completed && now - pending.timestamp < timeoutTime) {
            pending.handlers.push(callback)
            return
        }

        const outgoing = { handlers: [callback], completed: false, timestamp: now }
        this.requests[path] = outgoing

        const done = (success, data, expiresAt) => runOnMain(() => {
            if (outgoing.completed) return
            outgoing.completed = true
            if (this.requests[path] == outgoing) {
                delete this.requests[path]
            }
            if (success) {
                this.cache[path] = {
                    data,
                    fetchedAt: Date.now(),
                    expiresAt: neverExpire ? Infinity : expiresAt,
                }
            }
            outgoing.handlers.forEach((handler) => safeCall(handler, success, data))
        })

        try {
            this.ensureAuth((ok, result) => {
                if (!ok) {
                    done(false, result)
                    return
                }
                if (this.bridge.available) {
                    this.bridgeGet(path, intent, done)
                } else {
                    this.directGet(path, intent, done, false)
                }
            })
        } catch (e) {
            done(false, this.failure(e))
        }
    }

    getWithRetries(path, intent, callback, neverExpire = false, _maxRetryCount = maxRetryCount, currentRetryCount = 0) {
        this.request(path, intent, (success, data) => {
            if (!success && currentRetryCount < _maxRetryCount) {
                const state = this.getAuthenticationState()
                if (state == AuthenticationState.REJECTED) {
                    ChatLog("§cSkyBlockPV request rejected. Not retrying.")
                    callback(false, data)
                    return
                } else if (state == AuthenticationState.INVALID_SESSION_TOKEN) {
                    ChatLog("§cSkyBlockPV request failed due to invalid session token. Not retrying.")
                    callback(false, data)
                    return
                }

                if (debug) {
                    ChatDebug(`Request failed, retrying ${currentRetryCount + 1}/${_maxRetryCount}`)
                }
                StartDelayedCallback(`sbpvRetry${path}#${++retryId}`, retryDelayMs, () => {
                    this.getWithRetries(path, intent, callback, neverExpire, _maxRetryCount, currentRetryCount + 1)
                })
                return
            }
            callback(success, data)
        }, neverExpire)
    }

    isUsingSkyBlockPV() {
        return this.bridge.available
    }

    isAuthenticated() {
        if (this.bridge.available) return this.bridge.isAuthenticated()
        return this.key != null
    }

    getAuthenticationState() {
        if (this.bridge.available && this.authenticationState != AuthenticationState.AUTHENTICATING) {
            if (this.bridge.isAuthenticated()) return AuthenticationState.SUCCEEDED
            if (this.authenticationState == AuthenticationState.SUCCEEDED) return AuthenticationState.REJECTED
        }
        return this.authenticationState
    }

    getCached = (path) => {
        const cached = this.cache[path]
        if (!cached || cached.expiresAt <= Date.now()) return null
        return cached.data
    }

    clearCache = () => {
        this.cache = {}
    }

    clearKey = () => {
        this.key = null
        this.lastAuthTry = 0
        this.authenticationState = AuthenticationState.NOT_ATTEMPTED
    }

    getPath = (path, callback, intent = "unknown", _maxRetryCount = 0) => {
        this.getWithRetries(path, intent, callback, false, _maxRetryCount)
    }
    getProfiles = (uuid, callback, intent = "unknown", _maxRetryCount = 0) => {
        this.getWithRetries(profilesPath(uuid), intent, callback, false, _maxRetryCount)
    }
    getPlayer = (uuid, callback, intent = "cache", _maxRetryCount = 0) => {
        this.getWithRetries(playerPath(uuid), intent, callback, true, _maxRetryCount)
    }
    getStatus = (uuid, callback, intent = "unknown", _maxRetryCount = 0) => {
        this.getWithRetries(statusPath(uuid), intent, callback, false, _maxRetryCount)
    }
    getGardenForProfile = (profileUuid, callback, intent = "unknown", _maxRetryCount = 0) => {
        this.getWithRetries(gardenPath(profileUuid), intent, callback, false, _maxRetryCount)
    }
    getMuseumForProfile = (profileUuid, callback, intent = "unknown", _maxRetryCount = 0) => {
        this.getWithRetries(museumPath(profileUuid), intent, callback, false, _maxRetryCount)
    }
}
export const pvClient = new SkyBlockPVClient()
