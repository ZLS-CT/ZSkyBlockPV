/*
    * Portions of this code are from the SkyBlockPv mod.
    * The SBPV half is a port of SBPV's client, session handling included. The Aaron's Mod half is only a fallback.
    *
    * What gets sent, and where (I have no control over either API):
    * - SBPV API (skyblock-pv.thatgravyboat.tech): your username, a randomized serverID used to verify that the account
    *   is real, and the UUIDs being looked up.
    * - Aaron's Mod API (api.azureaaron.net), only when SBPV fails or is rate limited: the UUIDs being looked up, and,
    *   unless Aaron's Mod already supplied a token, your UUID, your Minecraft profile PUBLIC key with Mojang's signature,
    *   and random data signed by your private key. The private key itself is never sent.
    * Your access token is only used by Minecraft's own joinServer call. Nothing is written to disk.
    *
    * Credit to Meowdding for the original implementation
    * Proofs:
    * https://github.com/meowdding/skyblock-pv/blob/master/src/main/kotlin/me/owdding/skyblockpv/api/PvAPI.kt
    * https://github.com/meowdding/skyblock-pv/blob/master/src/main/kotlin/me/owdding/skyblockpv/api/CachedApi.kt
    * https://github.com/meowdding/skyblock-pv/blob/master/src/main/kotlin/me/owdding/skyblockpv/api/CachedApis.kt
    * https://github.com/AzureAaron/aaron-mod/blob/HEAD/src/main/java/net/azureaaron/mod/utils/ApiAuthentication.java
*/

import { fetch } from "../ZRequest/fetch"
import { gameVersionString, isModLoaded, getInstalledModVersion, StartDelayedCallback, _ChatDebug, ChatDebug } from "../ZCore"

const apiRoot = "https://skyblock-pv.thatgravyboat.tech"
const aaronAuthUrl = "https://api.azureaaron.net/authenticate"
const aaronHypixelRoot = "https://api.azureaaron.net/hypixel/v2/"
const sbpvModId = "skyblockpv"
const aaronModId = "aaron-mod"
const fallbackPvVersion = "1.10.0"
const fallbackAaronVersion = `3.2.0+${gameVersionString}`
const aaronSignAlgorithm = "SHA256withRSA"
const cacheTime = 5 * 60 * 1000
const maxCachedPaths = 200
const timeoutTime = 30 * 1000
const authCooldownMs = 60 * 1000
const aaronAuthCooldownMs = 60 * 1000
const aaronTokenRefreshBufferMs = 5 * 60 * 1000
const sbpvRateLimitCooldownMs = 30 * 1000
const aaronRateLimitCooldownMs = 15 * 1000
const maxRetryAfterMs = 5 * 60 * 1000
const maxRetryCount = 3
const retryDelayMs = 1000
const chatPrefix = "§6[§bSkyBlockPV§6] §r"
const debug = false
const ByteBuffer = Java.class("java.nio.ByteBuffer")
const Signature = Java.class("java.security.Signature")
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

export const ApiEndpoint = {
    AUTO: "AUTO",
    SBPV: "SBPV",
    AARON: "AARON",
    AARON_FIRST: "AARON_FIRST",
}

const normalizeEndpoint = (endpoint, fallback = ApiEndpoint.AUTO) => {
    if (endpoint == null) return fallback
    const key = `${endpoint}`.trim().toUpperCase()
    if (ApiEndpoint[key]) return ApiEndpoint[key]
    return fallback
}
const ChatLog = (...strings) => _ChatDebug(chatPrefix, ...strings)

const compactUuid = (uuid) => `${uuid}`.trim().toLowerCase().replace(/-/g, "")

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

const aaronEndpoints = {
    profiles: (id) => `skyblock/profiles?uuid=${compactUuid(id)}`,
    player: (id) => `player?uuid=${compactUuid(id)}`,
    status: (id) => `status?uuid=${compactUuid(id)}`,
    garden: (id) => `skyblock/garden?profile=${formatUuid(id)}`,
    museum: (id) => `skyblock/museum?profile=${formatUuid(id)}`,
}

// null when Aaron's API has no equivalent for the path
const toAaronHypixelUrl = (path) => {
    const match = /^\/(profiles|player|status|garden|museum)\/([^/?#]+)$/.exec(`${path}`)
    return match ? `${aaronHypixelRoot}${aaronEndpoints[match[1]](match[2])}` : null
}

// Goes through a string because values may be Java numbers
const toInt = (value, fallback = 0) => {
    const parsed = parseInt(`${value}`, 10)
    return isNaN(parsed) ? fallback : parsed
}

const secondsUntil = (time) => Math.ceil((time - Date.now()) / 1000)

const parseRetryAfterMs = (headers, defaultMs) => {
    const seconds = toInt((headers || {})["retry-after"])
    return seconds > 0 ? Math.min(seconds * 1000, maxRetryAfterMs) : defaultMs
}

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
        if (debug) ChatDebug("Callback failed", e, e?.stack)
    }
}

// Everything that goes wrong, including fetch itself throwing, reaches onError. Otherwise callers would wait forever.
const sendRequest = (url, options, onResponse, onError) => {
    try {
        fetch(url, { ...options, fullResponse: true, timeout: timeoutTime })
            .then(onResponse)
            .catch(onError)
    } catch (e) {
        onError(e)
    }
}

const runInThread = (fn, onError) => {
    new Thread(() => {
        try {
            fn()
        } catch (e) {
            onError(e)
        }
    }).start()
}

const modLoaded = (modId) => {
    try {
        return !!isModLoaded(modId)
    } catch (e) { }
    try {
        return FabricLoader.getInstance().isModLoaded(modId)
    } catch (e) { }
    return false
}

const installedVersion = (modId, fallback) => {
    try {
        return `${getInstalledModVersion(modId) || fallback}`
    } catch (e) {
        return fallback
    }
}

const aaronVersion = () => installedVersion(aaronModId, fallbackAaronVersion)

const userAgent = () => `SkyBlockPV/${installedVersion(sbpvModId, fallbackPvVersion)}/${gameVersionString}`

const aaronUserAgent = () => `Aaron's Mod/${aaronVersion()} (${gameVersionString})`

class AaronModBridge {
    constructor() {
        this.available = false
        this.apiAuth = null
        if (!modLoaded(aaronModId)) return

        try {
            this.apiAuth = Java.class("net.azureaaron.mod.utils.ApiAuthentication")
            this.available = this.apiAuth != null
        } catch (e) {
            this.available = false
            if (debug) ChatDebug("Aaron's Mod is loaded but its ApiAuthentication could not be reached, using the built-in client", e)
        }
    }

    getToken() {
        if (!this.available) return null
        try {
            const token = this.apiAuth.getToken()
            if (token == null) return null
            const tokenText = `${token}`.trim()
            return tokenText.length > 0 ? tokenText : null
        } catch (e) {
            return null
        }
    }
}

class AaronModClient {
    constructor() {
        this.tokenInfo = null
        this.lastAuthTry = 0
        this.authWaiters = null
        this.keyPairExpired = false
        this.rateLimitUntil = 0
        this.bridge = new AaronModBridge()
    }

    startRateLimit(headers) {
        const until = Date.now() + parseRetryAfterMs(headers, aaronRateLimitCooldownMs)
        runOnMain(() => {
            this.rateLimitUntil = until
        })
    }

    isTokenValid() {
        if (!this.tokenInfo) return false
        const { issuedAt, expiresAt } = this.tokenInfo
        if (expiresAt <= 0) return true
        const buffer = expiresAt - issuedAt > aaronTokenRefreshBufferMs ? aaronTokenRefreshBufferMs : 0
        return Date.now() < expiresAt - buffer
    }

    getValidToken(allowBridge = true) {
        if (allowBridge) {
            const bridgeToken = this.bridge.getToken()
            if (bridgeToken) return { token: bridgeToken, fromBridge: true }
        }
        if (this.isTokenValid()) return { token: this.tokenInfo.token, fromBridge: false }
        return null
    }

    buildTokenRequest() {
        if (!Client.getProfileKeyPair) {
            return { error: new Error("ZJS does not expose Client.getProfileKeyPair"), expired: false }
        }
        const keyPair = Client.getProfileKeyPair()
        if (!keyPair) {
            return { error: new Error("Failed to fetch Minecraft profile key pair"), expired: false }
        }
        if (keyPair.expired) {
            return { error: new Error("Minecraft profile key pair has expired"), expired: true }
        }

        const publicKey = `${Base64.getMimeEncoder().encodeToString(keyPair.publicKey.getEncoded())}`
        const publicKeySignature = `${Base64.getEncoder().encodeToString(keyPair.publicKeySignature)}`

        const signature = Signature.getInstance(aaronSignAlgorithm)
        const randomUuid = UUID.randomUUID()
        const buffer = ByteBuffer.allocate(16)
        buffer.putLong(randomUuid.getMostSignificantBits())
        buffer.putLong(randomUuid.getLeastSignificantBits())
        const originalBytes = buffer.array()

        signature.initSign(keyPair.privateKey)
        signature.update(originalBytes)
        const signedBytes = signature.sign()

        return {
            request: {
                keyPair: {
                    uuid: `${keyPair.uuid}`,
                    publicKey: publicKey,
                    publicKeySignature: publicKeySignature,
                    expiresAt: toInt(keyPair.expiresAt),
                },
                signedData: {
                    original: `${Base64.getEncoder().encodeToString(originalBytes)}`,
                    signed: `${Base64.getEncoder().encodeToString(signedBytes)}`,
                },
                mod: aaronModId,
                minecraftVersion: `${gameVersionString}`,
                modVersion: aaronVersion(),
            },
        }
    }

    finishAuth(ok, error, tokenInfo = null, expired = false) {
        runOnMain(() => {
            const waiters = this.authWaiters
            if (!waiters) return
            this.authWaiters = null
            // Minecraft can't renew an expired key pair without a restart, so there is no point in trying again
            if (expired) this.keyPairExpired = true
            this.tokenInfo = ok ? tokenInfo : null
            if (debug) ChatDebug(`Aaron API authentication ${ok ? "succeeded" : "failed"}`, error ?? "")

            const result = ok ? { token: tokenInfo.token, fromBridge: false } : { error: error }
            waiters.forEach((callback) => safeCall(callback, ok, result))
        })
    }

    authenticate(callback) {
        if (this.authWaiters) {
            this.authWaiters.push(callback)
            return
        }
        this.authWaiters = [callback]
        this.lastAuthTry = Date.now()

        const fail = (error, expired = false) => this.finishAuth(false, error, null, expired)

        runInThread(() => {
            const built = this.buildTokenRequest()
            if (built.error) {
                fail(built.error, built.expired)
                return
            }

            sendRequest(aaronAuthUrl, {
                method: "POST",
                headers: {
                    "User-Agent": aaronUserAgent(),
                    "Accept": "application/json",
                },
                body: built.request,
            }, (response) => {
                const status = response.status
                if (!isOk(status)) {
                    if (status == 429) this.startRateLimit(response.headers)
                    fail(new Error(`Aaron API authentication failed (${status})`))
                    return
                }

                const parsed = JSON.parse(response.body)
                const token = `${parsed?.token ?? ""}`.trim()
                if (token.length == 0) {
                    fail(new Error("Aaron API authentication returned an empty token"))
                    return
                }

                this.finishAuth(true, null, {
                    token,
                    issuedAt: toInt(parsed.issuedAt, Date.now()),
                    expiresAt: toInt(parsed.expiresAt),
                })
            }, (e) => fail(e))
        }, (e) => fail(e))
    }

    ensureAuth(callback, force = false) {
        const existing = this.getValidToken(!force)
        if (existing) {
            callback(true, existing)
            return
        }
        if (this.authWaiters) {
            this.authWaiters.push(callback)
            return
        }
        if (this.keyPairExpired) {
            callback(false, { error: new Error("Minecraft profile key pair has expired") })
            return
        }
        if (!force && this.lastAuthTry > 0 && Date.now() - this.lastAuthTry < aaronAuthCooldownMs) {
            const seconds = secondsUntil(this.lastAuthTry + aaronAuthCooldownMs)
            callback(false, { error: new Error(`Aaron API authentication failed, retrying in ${seconds}s`) })
            return
        }
        this.authenticate(callback)
    }

    // Returns false if the token was already replaced, so a late 401 can't throw away a newer one
    invalidateToken(token) {
        if (this.tokenInfo?.token !== token) return false
        this.tokenInfo = null
        return true
    }

    fetchUrl(url, path, token, fromBridge, done, retried) {
        sendRequest(url, {
            headers: {
                "User-Agent": aaronUserAgent(),
                "Accept": "application/json",
                "Authorization": `Bearer ${token}`,
            },
        }, (response) => {
            const status = response.status
            if (isOk(status)) {
                let data
                try {
                    data = JSON.parse(response.body)
                } catch (e) {
                    done(false, { error: e, status })
                    return
                }
                done(true, data, Date.now() + cacheTime)
                return
            }

            if (status == 401 && !retried) {
                if (debug) ChatDebug(`Got 401 from Aaron API for ${path}, re-authenticating`)
                runOnMain(() => {
                    const invalidated = this.invalidateToken(token)
                    this.ensureAuth((ok, result) => {
                        if (ok) {
                            this.fetchUrl(url, path, result.token, result.fromBridge, done, true)
                        } else {
                            done(false, result)
                        }
                    }, fromBridge || invalidated)
                })
                return
            }

            if (status == 401) runOnMain(() => this.invalidateToken(token))
            if (status == 429) this.startRateLimit(response.headers)

            done(false, {
                error: new Error(`Aaron API request failed for ${path} (${status})`),
                status,
                body: response.body,
            })
        }, (e) => done(false, { error: e }))
    }

    get(path, done) {
        const url = toAaronHypixelUrl(path)
        if (!url) {
            done(false, { error: new Error(`Aaron API does not support path ${path}`) })
            return
        }
        if (Date.now() < this.rateLimitUntil) {
            const seconds = secondsUntil(this.rateLimitUntil)
            done(false, {
                error: new Error(`Aaron API rate limited, retrying in ${seconds}s`),
                status: 429,
            })
            return
        }
        this.ensureAuth((ok, result) => {
            if (!ok) {
                done(false, result)
                return
            }
            this.fetchUrl(url, path, result.token, result.fromBridge, done, false)
        })
    }

    clearToken() {
        this.tokenInfo = null
        this.lastAuthTry = 0
        this.keyPairExpired = false
        this.rateLimitUntil = 0
    }
}

class SkyBlockPVBridge {
    constructor() {
        this.available = false
        this.error = null
        if (!modLoaded(sbpvModId)) return

        try {
            this.pvApi = Java.class("me.owdding.skyblockpv.api.PvAPI").INSTANCE
            this.Continuation = Java.class("kotlin.coroutines.Continuation")
            this.emptyContext = Java.class("kotlin.coroutines.EmptyCoroutineContext").INSTANCE
            this.suspended = Java.class("kotlin.coroutines.intrinsics.CoroutineSingletons").COROUTINE_SUSPENDED
            this.available = this.pvApi != null
        } catch (e) {
            this.error = e
            this.available = false
            if (debug) ChatDebug("SkyBlockPV is loaded but its PvAPI could not be reached, using the built-in client", e)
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

        let returned
        try {
            returned = invoke(new this.Continuation({
                getContext: () => this.emptyContext,
                resumeWith: (result) => resume(result),
            }))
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
        this.sbpvRateLimitUntil = 0
        this.authWaiters = null
        this.cache = {}
        this.requests = {}
        this.defaultEndpoint = ApiEndpoint.AUTO
        this.bridge = new SkyBlockPVBridge()
        this.aaronClient = new AaronModClient()
    }

    failure(error, extra = {}) {
        return {
            error: error,
            state: this.getAuthenticationState(),
            ...extra,
        }
    }

    startRateLimit(headers, defaultMs) {
        const until = Date.now() + parseRetryAfterMs(headers, defaultMs)
        runOnMain(() => {
            this.sbpvRateLimitUntil = until
        })
    }

    joinServer() {
        const serverId = `${UUID.randomUUID().toString()}`
        // I don't save this, read top of file
        Client.joinServerSession(serverId)
        return { username: `${ZPlayer.getName()}`, serverId }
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
            if (debug) ChatDebug(`SkyBlockPV authentication ${ok ? "succeeded" : "failed"} (${state})`, error ?? "")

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
            runInThread(() => {
                this.bridge.authenticate(bypassCache, (success, value) => {
                    if (success && this.bridge.isAuthenticated()) {
                        this.finishAuth(true, null, AuthenticationState.SUCCEEDED)
                    } else {
                        this.finishAuth(false, success ? new Error("SkyBlockPV failed to authenticate") : value, AuthenticationState.REJECTED)
                    }
                })
            }, (e) => this.finishAuth(false, e, AuthenticationState.REJECTED))
            return
        }

        const fail = (e) => this.finishAuth(false, e, this.classifyAuthError(e))

        runInThread(() => {
            const session = this.joinServer()

            sendRequest(`${apiRoot}/authenticate${bypassCache ? "?bypassCache=true" : ""}`, {
                headers: {
                    "User-Agent": userAgent(),
                    "x-minecraft-username": session.username,
                    "x-minecraft-server": session.serverId,
                },
            }, (response) => {
                const status = response.status
                const key = isOk(status) ? `${response.body ?? ""}`.trim() : ""
                if (key.length > 0) {
                    this.finishAuth(true, null, AuthenticationState.SUCCEEDED, key)
                    return
                }
                if (status == 429) this.startRateLimit(response.headers, authCooldownMs)
                const state = status == 429 ? AuthenticationState.PV_RATE_LIMIT : AuthenticationState.REJECTED
                this.finishAuth(false, new Error(`SkyBlockPV authentication failed (${status})`), state)
            }, fail)
        }, fail)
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
            const seconds = secondsUntil(this.lastAuthTry + authCooldownMs)
            callback(false, this.failure(new Error(`SkyBlockPV authentication failed, retrying in ${seconds}s`)))
            return
        }
        this.authenticate(callback)
    }

    // Returns false if the key was already replaced, so a late 401 can't throw away a newer one
    invalidateKey(key) {
        if (this.key !== key) return false
        this.key = null
        return true
    }

    directGet(path, intent, done, retried) {
        const key = this.key
        sendRequest(`${apiRoot}${path}`, {
            headers: {
                "User-Agent": userAgent(),
                "Authorization": key,
                "X-Intent": intent ?? "unknown",
            },
        }, (response) => {
            const status = response.status
            if (isOk(status)) {
                const data = JSON.parse(response.body)
                const expireIn = toInt((response.headers || {})["x-backend-expire-in"], cacheTime)
                done(true, data, Date.now() + expireIn)
                return
            }

            if (status == 401 && !retried) {
                if (debug) ChatDebug(`Got 401 for ${path}, re-authenticating`)
                runOnMain(() => {
                    const invalidated = this.invalidateKey(key)
                    this.ensureAuth((ok, result) => {
                        if (ok) {
                            this.directGet(path, intent, done, true)
                        } else {
                            done(false, result)
                        }
                    }, invalidated)
                })
                return
            }

            if (status == 401) {
                runOnMain(() => {
                    if (this.invalidateKey(key)) this.authenticationState = AuthenticationState.REJECTED
                })
            }

            const extra = { status, body: response.body }
            if (status == 429) {
                this.startRateLimit(response.headers, sbpvRateLimitCooldownMs)
                extra.state = AuthenticationState.PV_RATE_LIMIT
            }
            done(false, this.failure(new Error(`SkyBlockPV request failed for ${path} (${status})`), extra))
        }, (e) => done(false, this.failure(e)))
    }

    bridgeGet(path, intent, done) {
        runInThread(() => {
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
                    expiresAt = toInt(value.getSecond().toEpochMilliseconds(), expiresAt)
                } catch (e) { }
                done(true, data, expiresAt)
            })
        }, (e) => done(false, this.failure(e)))
    }

    // Leaves room for one new entry. Only evicts live entries (oldest first) if dropping the expired ones wasn't enough.
    removeOldCache() {
        const now = Date.now()
        Object.keys(this.cache).forEach((path) => {
            if (this.cache[path].expiresAt <= now) delete this.cache[path]
        })
        const paths = Object.keys(this.cache)
        const excessCount = Math.max(0, paths.length - maxCachedPaths + 1)
        paths.slice(0, excessCount).forEach((path) => delete this.cache[path])
    }

    isFallbackStatus(result) {
        if (result?.state == AuthenticationState.PV_RATE_LIMIT) return true
        // No status means it never got a response (auth failure, timeout, unreadable data)
        const status = result?.status
        if (status == null) return true
        return status == 401 || status == 429 || status >= 500
    }

    shouldFallbackToAaron(path, result) {
        if (!toAaronHypixelUrl(path)) return false
        return this.isFallbackStatus(result)
    }

    // Asking again won't change the answer to a bad request or a missing profile
    isRetryable(result) {
        const status = result?.status
        if (status == null || status == 401 || status == 408 || status == 429) return true
        return status < 400 || status >= 500
    }

    runSbpv(path, intent, onDone) {
        if (Date.now() < this.sbpvRateLimitUntil) {
            onDone(false, this.failure(
                new Error(`SkyBlockPV rate limited, retrying in ${secondsUntil(this.sbpvRateLimitUntil)}s`),
                { status: 429, state: AuthenticationState.PV_RATE_LIMIT },
            ))
            return
        }
        try {
            this.ensureAuth((ok, result) => {
                if (!ok) {
                    onDone(false, result)
                    return
                }
                if (this.bridge.available) {
                    this.bridgeGet(path, intent, onDone)
                } else {
                    this.directGet(path, intent, onDone, false)
                }
            })
        } catch (e) {
            onDone(false, this.failure(e))
        }
    }

    request(path, intent, callback, neverExpire = false, endpoint = this.defaultEndpoint) {
        const resolvedEndpoint = normalizeEndpoint(endpoint, this.defaultEndpoint)
        const now = Date.now()
        const cached = this.cache[path]
        if (cached && cached.expiresAt > now) {
            safeCall(callback, true, cached.data)
            return
        }
        if (cached) {
            delete this.cache[path]
        }

        const requestKey = `${resolvedEndpoint}:${path}`
        const pending = this.requests[requestKey]
        if (pending && !pending.completed && now - pending.timestamp < timeoutTime) {
            pending.handlers.push(callback)
            return
        }

        const outgoing = { handlers: [callback], completed: false, timestamp: now }
        this.requests[requestKey] = outgoing

        const done = (success, data, expiresAt) => runOnMain(() => {
            if (outgoing.completed) return
            outgoing.completed = true
            if (this.requests[requestKey] == outgoing) {
                delete this.requests[requestKey]
            }
            if (success) {
                this.removeOldCache()
                this.cache[path] = {
                    data,
                    fetchedAt: Date.now(),
                    expiresAt: neverExpire ? Infinity : expiresAt,
                }
            }
            outgoing.handlers.forEach((handler) => safeCall(handler, success, data))
        })

        if (resolvedEndpoint == ApiEndpoint.SBPV) {
            this.runSbpv(path, intent, done)
            return
        }

        if (resolvedEndpoint == ApiEndpoint.AARON) {
            this.aaronClient.get(path, done)
            return
        }

        if (resolvedEndpoint == ApiEndpoint.AARON_FIRST) {
            if (!toAaronHypixelUrl(path) || this.aaronClient.keyPairExpired || now < this.aaronClient.rateLimitUntil) {
                this.runSbpv(path, intent, done)
                return
            }
            this.aaronClient.get(path, (ok, data, expiresAt) => {
                if (ok) {
                    done(true, data, expiresAt)
                    return
                }
                if (!this.isFallbackStatus(data)) {
                    done(false, data)
                    return
                }
                runOnMain(() => {
                    if (outgoing.completed) return
                    if (debug) ChatDebug(`Falling back to SkyBlockPV for ${path}`)
                    this.runSbpv(path, intent, (sbpvOk, sbpvData, sbpvExpiresAt) => {
                        if (sbpvOk) {
                            done(true, sbpvData, sbpvExpiresAt)
                            return
                        }
                        done(false, {
                            ...sbpvData,
                            primaryError: data,
                        })
                    })
                })
            })
            return
        }

        const tryFallback = (primaryResult) => runOnMain(() => {
            if (outgoing.completed) return
            if (debug) ChatDebug(`Falling back to Aaron API for ${path}`)
            this.aaronClient.get(path, (fallbackOk, fallbackData, fallbackExpiresAt) => {
                if (fallbackOk) {
                    done(true, fallbackData, fallbackExpiresAt)
                    return
                }
                if (primaryResult) {
                    done(false, {
                        ...primaryResult,
                        fallbackError: fallbackData,
                    })
                    return
                }
                done(false, this.failure(
                    fallbackData?.error || new Error(`Fallback request failed for ${path}`),
                    {
                        state: AuthenticationState.PV_RATE_LIMIT,
                        status: fallbackData?.status ?? 429,
                        fallbackError: fallbackData,
                    },
                ))
            })
        })

        if (now < this.sbpvRateLimitUntil) {
            if (toAaronHypixelUrl(path)) {
                tryFallback(null)
                return
            }
            done(false, this.failure(
                new Error(`SkyBlockPV rate limited, retrying in ${secondsUntil(this.sbpvRateLimitUntil)}s`),
                { status: 429, state: AuthenticationState.PV_RATE_LIMIT },
            ))
            return
        }

        this.runSbpv(path, intent, (ok, data, expiresAt) => {
            if (ok) {
                done(true, data, expiresAt)
                return
            }
            if (this.shouldFallbackToAaron(path, data)) {
                tryFallback(data)
                return
            }
            done(false, data)
        })
    }

    getWithRetries(path, intent, callback, neverExpire = false, _maxRetryCount = maxRetryCount, currentRetryCount = 0, endpoint = this.defaultEndpoint) {
        const resolvedEndpoint = normalizeEndpoint(endpoint, this.defaultEndpoint)
        this.request(path, intent, (success, data) => {
            if (!success && currentRetryCount < _maxRetryCount && this.isRetryable(data)) {
                const aaronUnavailable = !toAaronHypixelUrl(path) || this.aaronClient.keyPairExpired
                if (resolvedEndpoint == ApiEndpoint.AARON && aaronUnavailable) {
                    callback(false, data)
                    return
                }
                if (resolvedEndpoint == ApiEndpoint.SBPV || aaronUnavailable) {
                    const state = this.getAuthenticationState()
                    if (state == AuthenticationState.REJECTED) {
                        ChatLog("§cSkyBlockPV request rejected. Not retrying.")
                        callback(false, data)
                        return
                    }
                    if (state == AuthenticationState.INVALID_SESSION_TOKEN) {
                        ChatLog("§cSkyBlockPV request failed due to invalid session token. Not retrying.")
                        callback(false, data)
                        return
                    }
                }

                if (debug) ChatDebug(`Request failed, retrying ${currentRetryCount + 1}/${_maxRetryCount}`)
                StartDelayedCallback(`sbpvRetry${path}#${++retryId}`, retryDelayMs, () => {
                    this.getWithRetries(path, intent, callback, neverExpire, _maxRetryCount, currentRetryCount + 1, resolvedEndpoint)
                })
                return
            }
            callback(success, data)
        }, neverExpire, resolvedEndpoint)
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
        this.sbpvRateLimitUntil = 0
        this.authenticationState = AuthenticationState.NOT_ATTEMPTED
        this.aaronClient.clearToken()
    }

    setEndpoint = (endpoint) => {
        this.defaultEndpoint = normalizeEndpoint(endpoint, ApiEndpoint.AUTO)
        return this.defaultEndpoint
    }

    getEndpoint = () => {
        return this.defaultEndpoint
    }

    getPath = (path, callback, intent = "unknown", _maxRetryCount = 0, endpoint = this.defaultEndpoint) => {
        this.getWithRetries(path, intent, callback, false, _maxRetryCount, 0, endpoint)
    }
    getProfiles = (uuid, callback, intent = "unknown", _maxRetryCount = 0, endpoint = this.defaultEndpoint) => {
        this.getWithRetries(profilesPath(uuid), intent, callback, false, _maxRetryCount, 0, endpoint)
    }
    getPlayer = (uuid, callback, intent = "cache", _maxRetryCount = 0, endpoint = this.defaultEndpoint) => {
        this.getWithRetries(playerPath(uuid), intent, callback, true, _maxRetryCount, 0, endpoint)
    }
    getStatus = (uuid, callback, intent = "unknown", _maxRetryCount = 0, endpoint = this.defaultEndpoint) => {
        this.getWithRetries(statusPath(uuid), intent, callback, false, _maxRetryCount, 0, endpoint)
    }
    getGardenForProfile = (profileUuid, callback, intent = "unknown", _maxRetryCount = 0, endpoint = this.defaultEndpoint) => {
        this.getWithRetries(gardenPath(profileUuid), intent, callback, false, _maxRetryCount, 0, endpoint)
    }
    getMuseumForProfile = (profileUuid, callback, intent = "unknown", _maxRetryCount = 0, endpoint = this.defaultEndpoint) => {
        this.getWithRetries(museumPath(profileUuid), intent, callback, false, _maxRetryCount, 0, endpoint)
    }
}
export const pvClient = new SkyBlockPVClient()
