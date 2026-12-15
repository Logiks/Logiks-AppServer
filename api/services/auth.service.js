"use strict";

const jwt = require("jsonwebtoken");
const bcrypt = require("bcrypt");

const JWT_SECRET = CONFIG.authjwt.secret;
const JWT_ALGORITHM = CONFIG.authjwt.algorithm || "HS256";//RS256, HS256
const ACCESS_TOKEN_TTL = Number(CONFIG.authjwt.access_token_ttl || 3600);              // seconds
const REFRESH_TOKEN_TTL = Number(CONFIG.authjwt.refresh_token_ttl || 7 * 24 * 3600);   // seconds

// Redis DB for auth-related state (you can use a dedicated DB index)
const authRedis = _CACHE.getRedisInstance();

const S2STOKENS_MAX = 10;
const TLTOKENS_MAX = 10;
const GEO_DISTANCE_MAX = 10000;
const FEDERATED_LOGIN_TIMEOUT = 2 * 60; // 5 minutes

// Failed password attempts per account; after LOGIN_MAX_ATTEMPTS the account is locked for LOGIN_LOCK_SECONDS
const LOGIN_MAX_ATTEMPTS = Number(CONFIG.security?.login_max_attempts || 5);
const LOGIN_LOCK_SECONDS = Number(CONFIG.security?.login_lock_seconds || 15 * 60);

const TLTOKEN_SCOPES = ["/api"];
const S2STOKEN_SCOPES = ["/api/*"];

authRedis.on("error", (err) => {
	// eslint-disable-next-line no-console
	console.error("❌ Auth Redis error:", err);
});

module.exports = {
	name: "auth",

	actions: {
		/**
		 * Short Lived Tokens that give temporary access to limited part of system
		 * Used for opening application first page, etc
		 * POST /api/public/auth/tltoken
		 * POST /auth/tltoken
		 */
		tltoken: {
			rest: {
				method: "POST",
				path: "/tltoken"
			},
			meta: {
				// scopes: ["docs:read"] // only those with docs:read (tenant-aware) see docs
				// deviceType: { type: "string", optional: true, default: "web" },
				// deviceid: "string",//{ type: "string", optional: true, default: "" },
			},
			params: {
				// appid: "string",
				geolocation: { type: "string", optional: true, default: "0,0" },
			},
			async handler(ctx) {
				return this.issueTimeLimitedToken(ctx);
			}
		},

		/**
		 * Server 2 Server token issuance for device level access or server to server communication, 
		 * they give absolute access to limited part of system
		 * 
		 * This used for IOT systems or S2S communications
		 * 
		 * POST /api/public/auth/s2stoken
		 * POST /auth/s2stoken
		 */
		s2stoken: {
			rest: {
				method: "POST",
				path: "/s2stoken"
			},
			params: {
				appid: "string",
				appkey: "string",
				deviceid: "string",//{ type: "string", optional: true, default: "" },
				deviceType: { type: "string", optional: true, default: "web" },
				geolocation: { type: "string", optional: true, default: "0,0" },
			},
			async handler(ctx) {
				//Check appkey is valid with valid appid
				if(ctx.params.appid!=ctx.meta.appInfo.appid) {
					throw new LogiksError("APPID Mismatch", 401);
				}

				//check if ip lock is enabled for this device, if yes, then check remoteIP
				const ipAllowed = await AUTHKEY.checkClientIP(ctx.meta.remoteIP, ctx.meta.appInfo.appid, false);
				if(!ipAllowed) {
					throw new LogiksError("IP Whitelisting Required for S2S Calls", 401);
				}
				
				//check if geofencing is enabled, if yes, then validate the geofencing and generart logs for every change

				//Check deviceid preloaded, else load it into waiting queue till approved

				const apiInfo = await AUTHKEY.getAPIKeyInfo(ctx.params.appkey, "s2s");
				if(!apiInfo) {
					throw new LogiksError("Invalid APPKEY", 401);
				}

				return this.issueS2SToken(ctx, apiInfo);
			}
		},

		//To generate token for external servers, testing Code
		generateToken: {
			rest: {
				method: "POST",
				path: "/generateToken"
			},
			params: {
				encrypt: "boolean",
				user: "object"
			},
			async handler(ctx) {
				if(!isDevelopment) {
					throw new LogiksError(
						"Restricted, Only Development Environment has access to this API",
						404,
						"RESTRICTED_ENVIRONMENT"
					);
				}

				const token = await AUTHTOKEN.generateToken(ctx.meta.appInfo.appid, ctx.params.user, ctx, ctx.params.encrypt);
				return { token };
			}
		},

		// Internal only: exposing it on the web would let anyone decode any token they hold
		verifyToken: {
			params: {
				appid: "string",
				token: "string",
			},
			async handler(ctx) {
				//Check appkey is valid with valid appid
				if(ctx.params.appid!=ctx.meta.appInfo.appid) {
					throw new LogiksError("APPID Mismatch", 401);
				}

				const { appid: appId, token } = ctx.params;

				const decodedToken = await AUTHTOKEN.verifyToken(appId, token, ctx);

				if(!decodedToken) {
					throw new LogiksError("Invalid Token", 401);
				} else {
					return {
						"status": "success",
						"token": decodedToken
					};
				}
			}
		},

		//For magic link login related system
		applink: {
			rest: {
				method: "GET",
				fullPath: "/auth/applink/:hashid",
			},
			async handler(ctx) {
				const hashId = ctx.params.hashid;

				const redirectionData = await _CACHE.fetchDataSync(`NAV:${hashId}`);

				let redirectURL = redirectionData?.url;
				const encrypted = redirectionData?.encrypted;
				const userInfo = redirectionData?.userInfo;
				// appID
				// navID

				if(redirectURL) {
					if(!ctx.meta.user || !userInfo || userInfo.userId != ctx.meta.user.userId) {
						throw new LogiksError(
							"Invalid Link",
							404,
							"LINK_NOT_FOUND"
						);
					}
					
					const newToken = await AUTHTOKEN.generateToken(ctx.meta.appInfo.appid, ctx.meta.user, ctx, encrypted);

					if(redirectURL.indexOf("?")>=6) {
						redirectURL += "&token="+newToken;
					} else {
						redirectURL += "?token="+newToken;
					}
					
					ctx.meta.$statusCode = 302;
					ctx.meta.$responseHeaders = {
						Location: redirectURL
					};
					return redirectURL;
				} else {
					throw new LogiksError(
						"Invalid Link",
						404,
						"LINK_NOT_FOUND"
					);
				}
			}	
		},

		/**
		 * Generate Auth Link
		 * POST /api/public/auth/authlink
		 * POST /auth/authlink
		 */
		authlink: {
			rest: {
				method: "POST",
				fullPath: "/auth/authlink",
			},
			params: {
				loginId: "string",
				geolocation: { type: "string", optional: true, default: "0,0" }
			},
			async handler(ctx) {
				const appId = ctx.meta.appInfo.appid;
				const loginId = ctx.params.loginId;
				const geolocation = ctx.params.geolocation;
				const linkToken = UNIQUEID.generate(20);

				const fedLogin = await AUTHFEDERATED.getFederatedLoginEndpoint(appId, loginId, ctx);
				if(!fedLogin) {
					await log_login_error({
						"guid": "-",
						"userId": "-",
						"geolocation": geolocation
					}, "FEDERATED-AUTHLINK", "/authlink", "Invalid Federated Login Attempt", ctx);
					throw new LogiksError("Invalid Federated Login Attempt", 401);
				}

				return _.extend({
					"status": "success",
					"authlink": false,//`${ctx.meta.serverHost}/auth/federated-login/${loginId}?linktoken=${linkToken}`,
					"logout": `${ctx.meta.serverHost}/auth/logout?linktoken=${linkToken}`,
				}, fedLogin);
			}
		},

		/**
		 * Called while returning from LogiksAuth Pages
		 * POST /api/public/auth/logiksauth-login
		 * POST /auth/logiksauth-login
		 */
		// logiksAuthLogin: {
		// 	rest: {
		// 		method: "GET",
		// 		path: "/logiksauth-login"
		// 	},
		// 	async handler(ctx) {
		// 		console.log("FEDERATED_LOGIN_logiksAuthLogin", { url: req.url, method: req.method, headers: req.headers, query: req.query, body: req.body, params: req.params, meta: ctx.meta });
		// 		//http://192.168.0.27:6008/?client_id=demo&client_key=BO-uTCu4VF0-XhffsBjCefBSrWorVfcFH_8x7m0dWVU&client_method=logiksauth
		// 		return {
		// 			"status": "success",
		// 			"message": "LogiksAuth login is not yet implemented"
		// 		}
		// 	}
		// },

		// //Starting of Federated Login section To allow 3rd party federated login (Google, Facebook, Apple, etc), called while returning to application
		federatedLoginGet: {
			rest: {
				method: "GET",
				fullPath: "/auth/federated-login/:uuid"
			},
			async handler(ctx) {
				// console.log("FEDERATED_LOGIN_GET", { "params": ctx.params, "headers": ctx.headers });
				const result = await AUTHLOGIN.doFederatedLogin(ctx.params.uuid, ctx);

				if(result.status=="success") {
					var userInfo = result.user;

					userInfo.userId = userInfo.userid;

					userInfo = await generateUserMap(userInfo, "0,0", ctx.meta.remoteIP, ctx.meta.appInfo.appid);

					const token = await this.issueTokensForUser(userInfo, ctx.meta.remoteIP, "web", ctx);
					const retokenId = UNIQUEID.generate(32);

					await authRedis.set(
						`fedretoken:${retokenId}`,
						JSON.stringify({ token, deviceType: "web", user: userInfo, ip: ctx.meta.remoteIP }),
						"EX",
						FEDERATED_LOGIN_TIMEOUT
					);
					var redirectURL = "//"+ctx.meta.serverHost;
					if(!ctx.meta.serverHost) {
						redirectURL = "//";
					}
					redirectURL = redirectURL + (redirectURL.indexOf("?")>-1?"&":"?") + "retoken=" + retokenId;
					// console.log("X1", userInfo, token, redirectURL);

					ctx.meta.$statusCode = 302;
					ctx.meta.$responseHeaders = {
						Location: redirectURL
					};
					return redirectURL;
				} else {
					return result;
				}
			}
		},

		federatedLoginPost: {
			rest: {
				method: "POST",
				// fullPath: "/auth/federated-login/:uuid?"
				fullPath: "/auth/federated-login{/:uuid}"
			},
			async handler(ctx) {
				// console.log("FEDERATED_LOGIN_POST", { "params": ctx.params, "headers": ctx.headers });
				const result = await AUTHLOGIN.doFederatedLogin(ctx.params.uuid, ctx);

				if(result.status=="success") {
					var userInfo = result.user;
					userInfo.userId = userInfo.userid;

					userInfo = await generateUserMap(userInfo, "0,0", ctx.meta.remoteIP, ctx.meta.appInfo.appid);
					
					const token = await this.issueTokensForUser(userInfo, ctx.meta.remoteIP, "web", ctx);
					const retokenId = UNIQUEID.generate(32);

					await authRedis.set(
						`fedretoken:${retokenId}`,
						JSON.stringify({ token, deviceType: "web", user: userInfo, ip: ctx.meta.remoteIP }),
						"EX",
						FEDERATED_LOGIN_TIMEOUT
					);
					var redirectURL = "//"+ctx.meta.serverHost;
					if(!redirectURL) {
						redirectURL = "//";
					}
					redirectURL = redirectURL + (redirectURL.indexOf("?")>-1?"&":"?") + "retoken=" + retokenId;
					// console.log("X2", userInfo, token, redirectURL);

					ctx.meta.$statusCode = 302;
					ctx.meta.$responseHeaders = {
						Location: redirectURL
					};
					return redirectURL;
				} else {
					var redirectURL = "//"+ctx.meta.serverHost;
					if(!redirectURL) {
						redirectURL = "//";
					}
					redirectURL = redirectURL + (redirectURL.indexOf("?")>-1?"&":"?") + "message=" + encodeURIComponent(result.message);
					
					ctx.meta.$statusCode = 302;
					ctx.meta.$responseHeaders = {
						Location: redirectURL
					};
					return redirectURL;
				}
			}
		},

		doTokenLogin: {
			rest: {
				method: "POST",
				path: "/fedtoken"
			},
			params: {
				retoken: "string",
				deviceid: { type: "string", optional: true, default: "" },
				deviceType: { type: "string", optional: true, default: "web" },
				geolocation: { type: "string", optional: true, default: "0,0" },
			},
			async handler(ctx) {
				// console.log("FEDERATED_LOGIN_POST", { "params": ctx.params, "headers": ctx.headers });
				var { deviceType, geolocation, retoken } = ctx.params;
				// One-time: read and delete together, so a retoken cannot be replayed
				const stored = await authRedis.getdel(`fedretoken:${retoken}`);

				if (!stored) {
					await log_login_error({
						"guid": "-",
						"userId": "-",
						"geolocation": geolocation
					}, "VERIFY-RETOKEN", "/retoken", "Invalid or expired Token (1)", ctx);
					throw new LogiksError("Invalid or expired Token", 401);
				}

				const parsed = JSON.parse(stored);
				if(!parsed) {
					await log_login_error({
						"guid": "-",
						"userId": "-",
						"geolocation": geolocation
					}, "VERIFY-RETOKEN", "/retoken", "Invalid or expired Token (2)", ctx);
					throw new LogiksError("Invalid or expired Token", 401);
				}

				if(ctx.meta.remoteIP != parsed.ip) {
					await log_login_error({
						"guid": parsed.user.guid,
						"userId": parsed.user.userid,
						"geolocation": geolocation
					}, "VERIFY-RETOKEN", "/retoken", "IP mismatch", ctx);
					throw new LogiksError("Invalid or expired Token (IP mismatch)", 401);
				}

				if(deviceType && deviceType != parsed.deviceType) {
					await log_login_error({
						"guid": parsed.user.guid,
						"userId": parsed.user.userid,
						"geolocation": geolocation
					}, "VERIFY-RETOKEN", "/retoken", "Device type mismatch", ctx);
					throw new LogiksError("Invalid or expired Token (Device type mismatch)", 401);
				}

				await log_login(parsed.user, "USER-LOGIN", "/retoken", ctx);
				return parsed.token;
			}
		},
		//Ending of Federated Login section

		/**
		 * Username/password login → access + refresh token.
		 * POST /api/public/auth/login
		 * POST /auth/login
		 */
		login: {
			// rest: "POST /login",
			rest: {
				method: "POST",
				path: "/login",
			},
			params: {
				username: "string",
				password: "string",
				deviceid: { type: "string", optional: true, default: "" },
				deviceType: { type: "string", optional: true, default: "web" },
				geolocation: { type: "string", optional: true, default: "0,0" },
			},
			async handler(ctx) {
				var { username, password, deviceType, geolocation } = ctx.params;

				const lockKey = `loginfail:${ctx.meta.appInfo.appid}:${String(username).toLowerCase()}`;
				const failedAttempts = parseInt(await authRedis.get(lockKey)) || 0;
				if(failedAttempts >= LOGIN_MAX_ATTEMPTS) {
					await log_login_error({
						"guid": "-",
						"userId": username,
						"geolocation": geolocation
					}, "USER-LOGIN", "/login", "Account locked after too many failed attempts", ctx);
					throw new LogiksError("Too many failed login attempts, try again later", 429, "LOGIN_LOCKED");
				}

				const userInfo = await USERS.verifyUser(username, password, ctx.meta.appInfo.appid);
				if(!userInfo) {
					const failed = await authRedis.incr(lockKey);
					if(failed === 1) await authRedis.expire(lockKey, LOGIN_LOCK_SECONDS);
					await log_login_error({
						"guid": "-",
						"userId": username,
						"geolocation": geolocation
					}, "USER-LOGIN", "/login", "Invalid credentials", ctx);
					throw new LogiksError("Invalid credentials", 401);
				}
				await authRedis.del(lockKey);

				var userDataUpdated = await generateUserMap(userInfo, geolocation, ctx.meta.remoteIP, ctx.meta.appInfo.appid);
				userDataUpdated.vcode = userInfo.vcode;
				
				//More fields to be used to authenticate user
				// {
				// 	tags: null,
				// 	registered_site: null,
				// 	vcode: null,
				// 	mauth: null,
				// 	refid: null,
				// }
				// console.log("userInfo", userInfo, userDataUpdated);

				//Password expiry
				if(userInfo.expires!=null && userInfo.expires.length>0) {
					const isPast = new Date(userInfo.expires) < new Date(moment().format("YYYY-MM-DD HH:mm:ss"));
					if(isPast) {
						await log_login_error({
							"guid": userInfo.guid,
							"userId": username,
							"geolocation": geolocation
						}, "USER-LOGIN", "/login", "Password expired, contact admin for renewing your password", ctx);
						throw new LogiksError("Password expired, contact admin for renewing your password", 401);
					}
				}

				//check if geofencing is enabled, if yes, then validate the geofencing and generart logs for every change
				if(userInfo.geolocation && userInfo.geolocation.length>0) {
					if(geolocation=="0,0") {
						await log_login_error({
							"guid": userInfo.guid,
							"userId": username,
							"geolocation": geolocation
						}, "USER-LOGIN", "/login", "Geolocation mandatory for proceeding with login", ctx);
						throw new LogiksError("Geolocation mandatory for proceeding with login", 401);
					}
					const geoDistance = MISC.geoDistanceMeters(userInfo.geolocation, geolocation);
					if(geoDistance>GEO_DISTANCE_MAX) {
						await log_login_error({
							"guid": userInfo.guid,
							"userId": username,
							"geolocation": geolocation
						}, "USER-LOGIN", "/login", "Locked by Geofence, you are not in allowed geolocation (1)", ctx);
						throw new LogiksError("Locked by Geofence, you are not in allowed geolocation (1)", 401);
					}
				}

				//check if ip lock is enabled for this device, if yes, then check remoteIP
				if(userInfo.geoip && userInfo.geoip.length>0 && userInfo.geoip!=ctx.meta.remoteIP) {
					await log_login_error({
						"guid": userInfo.guid,
						"userId": username,
						"geolocation": geolocation
					}, "USER-LOGIN", "/login", "Locked by Geofence, you are not in allowed geolocation (2)", ctx);
					throw new LogiksError("Locked by Geofence, you are not in allowed geolocation (2)", 401);
				}

				//Check deviceid if device lock is enabled, if yes, then check in log_devices for last access for the user
				await check_log_device(userInfo, ctx);
				
				//check_geofencing with office locations
				const allowedGeoAccess = await check_geofencing(userInfo, geolocation, ctx);
				if(!allowedGeoAccess) {
					await log_login_error({
						"guid": userInfo.guid,
						"userId": username,
						"geolocation": geolocation
					}, "USER-LOGIN", "/login", "Geofencing Locked, you are not within any allowed premises", ctx);
					throw new LogiksError("Geofencing Locked, you are not within any allowed premises", 401);
				}

				//Check is OTP/MFA Required
				const mfainfo = await USERS.hasMFA(userInfo.guid, username);
				//if Yes
				//If No
				if(!mfainfo) {
					//check if user has any MFA method enforced, if yes, then ask for OTP/MFA instead of giving access token
					if((CONFIG?.mfa?.mfa_strategy ?? CONFIG?.mfa?.strategy)=="enforce") {
						USERS.generateMFASecret(userInfo.guid, username);

						await log_login_error({
							"guid": userInfo.guid,
							"userId": username,
							"geolocation": geolocation
						}, "USER-LOGIN", "/login", "MFA Enabled, try again", ctx);
						throw new LogiksError("MFA Enabled, try again", 401);
					}
				}

				if(mfainfo) {
					const otpCode = await USERS.generateTOTPCode(userInfo.guid, username, userDataUpdated, ctx.meta.remoteIP, deviceType, geolocation);
					if(!otpCode) {
						await log_login_error({
							"guid": userInfo.guid,
							"userId": username,
							"geolocation": geolocation
						}, "USER-LOGIN", "/login", "OTP/TOTO generation failed", ctx);
						throw new LogiksError("OTP/TOTO generation failed", 401);
					}

					return {
						status: "mfa_required",
						identifier: otpCode.identifier,
						expires: otpCode.expires
					};
				} else {
					const token = await this.issueTokensForUser(userDataUpdated, ctx.meta.remoteIP, deviceType, ctx);
					await log_login(userDataUpdated, "USER-LOGIN", "/login", ctx);
					return token;
				}
			}
		},

		/**
		 * Verify OTP → access + refresh token.
		 * POST /api/public/auth/verify-otp
		 * POST /auth/verify-otp
		 */
		verifyOtp: {
			rest: {
				method: "POST",
				path: "/verify-otp"
			},
			params: {
				identifier: "string",
				otp: "string",
				deviceType: { type: "string", optional: true, default: "web" },
				geolocation: { type: "string", optional: true, default: "0,0" },
			},
			async handler(ctx) {
				const { identifier, otp, deviceType, geolocation } = ctx.params;

				const user = await USERS.valiateOTPCode(identifier, otp);

				if(!user) {
					await log_login_error({
						"guid": "-",
						"userId": "-",
						"geolocation": geolocation
					}, "USER-OTP", "/verify-otp", "Invalid OTP", ctx);
					throw new LogiksError("Invalid OTP", 401);
				}

				const token = await this.issueTokensForUser(user, ctx.meta.remoteIP, deviceType, ctx);
				await log_login(user, "USER-LOGIN-OTP", "/verify-otp", ctx);
				return token;
			}
		},

		/**
		 * Refresh token (rotating).
		 * POST /api/public/auth/refresh
		 * POST /auth/refresh
		 */
		refresh: {
			rest: {
				method: "POST",
				path: "/refresh"
			},
			params: {
				refreshToken: "string",
				deviceType: "string",
				geolocation: "string",
			},
			async handler(ctx) {
				const { refreshToken, deviceType, geolocation } = ctx.params;
				let payload;

				try {
					payload = jwt.verify(refreshToken, JWT_SECRET);
				} catch (err) {
					await log_login_error({
						"guid": "-",
						"userId": "-",
						"geolocation": geolocation
					}, "USER-REFRESH-LOGIN", "/refresh", "Invalid refresh token (1)", ctx);
					throw new LogiksError("Invalid refresh token", 401);
				}

				if (payload.type !== "refresh") {
					await log_login_error({
						"guid": "-",
						"userId": "-",
						"geolocation": geolocation
					}, "USER-REFRESH-LOGIN", "/refresh", "Invalid refresh token (2)", ctx);
					throw new LogiksError("Invalid refresh token type", 401);
				}

				const jti = payload.jti;
				const key = `refresh:${jti}`;
				// GETDEL: read and delete in one step, so two parallel refreshes cannot both succeed
				var stored = await authRedis.getdel(key);

				if (!stored) {
					await log_login_error({
						"guid": "-",
						"userId": "-",
						"geolocation": geolocation
					}, "USER-REFRESH-LOGIN", "/refresh", "Refresh token revoked", ctx);
					throw new LogiksError("Refresh token revoked", 401);
				}

				try {
					if(typeof stored == "string") stored = JSON.parse(stored);
				} catch(e) {
					await log_login_error({
						"guid": "-",
						"userId": "-",
						"geolocation": geolocation
					}, "USER-REFRESH-LOGIN", "/refresh", "Refresh token revoked", ctx);
					throw new LogiksError("Refresh token revoked (2)", 401);
				}

				// The refresh token was consumed above. It must be used by the same kind of client that received it, and
				// optionally from the same IP (CONFIG.security.refresh_bind_ip).
				if(stored.deviceType && deviceType !== stored.deviceType) {
					await log_login_error({
						"guid": "-",
						"userId": "-",
						"geolocation": geolocation
					}, "USER-REFRESH-LOGIN", "/refresh", "Refresh token used by a different device type", ctx);
					throw new LogiksError("Invalid refresh token", 401);
				}
				if(CONFIG.security?.refresh_bind_ip === true && stored.ip && stored.ip !== ctx.meta.remoteIP) {
					await log_login_error({
						"guid": "-",
						"userId": "-",
						"geolocation": geolocation
					}, "USER-REFRESH-LOGIN", "/refresh", "Refresh token used from a different IP", ctx);
					throw new LogiksError("Invalid refresh token", 401);
				}

				var userInfo = await authRedis.get(`user:${stored.sessionId}`);
				try {
					userInfo = JSON.parse(userInfo);
					if(!userInfo) throw new Error("no session");
				} catch(e) {
					await log_login_error({
						"guid": "-",
						"userId": "-",
						"geolocation": geolocation
					}, "USER-REFRESH-LOGIN", "/refresh", "User Info Missing, try login again", ctx);
					throw new LogiksError("User Info Missing, try login again", 401);
				}

				// Roles, scopes and privilege are read again, so a blocked user or a removed role does not survive a refresh
				let freshUser = null;
				try {
					freshUser = await USERS.getUserInfo(userInfo.userId, {"lgks_users.guid": userInfo.guid}, true);
				} catch(e) {
					freshUser = null;
				}
				if(!freshUser || freshUser.blocked === "true") {
					await authRedis.del(`user:${stored.sessionId}`);
					await SESSVAR.destroy(stored.sessionId);
					await log_login_error({
						"guid": userInfo.guid,
						"userId": userInfo.userId,
						"geolocation": geolocation
					}, "USER-REFRESH-LOGIN", "/refresh", "Account is no longer active", ctx);
					throw new LogiksError("Session ended, please log in again", 401);
				}
				userInfo = await generateUserMap(freshUser, geolocation, ctx.meta.remoteIP, ctx.meta.appInfo.appid);

				const token = await this.issueTokensForUser(userInfo, ctx.meta.remoteIP, deviceType, ctx);

				// Temporary session variables move to the new session
				await SESSVAR.transfer(stored.sessionId, jwt.decode(token.refreshToken).jti.replace("ref:", ""));

				// The old session record only lives on for a short grace period (requests already in flight with the old access token)
				await authRedis.expire(`user:${stored.sessionId}`, 60);
				await authRedis.srem(`user_sessions:${stored.tenantId}:${stored.userId}`, jti);

				await log_login(userInfo, "USER-REFRESH-LOGIN", "/refresh", ctx);
				return token;
			}
		},

		/**
		 * Logout current device (single session).
		 * POST /api/auth/logout
		 */
		logout: {
			rest: {
				method: "POST",
				path: "/logout"
			},
			meta: {
				scopes: [] // any authenticated user
			},
			params: {
				refreshToken: { type: "string", optional: true },
				accessToken: { type: "string", optional: true }
			},
			async handler(ctx) {
				const { refreshToken, accessToken } = ctx.params;

				// Revoke refresh
				if (refreshToken) {
					try {
						const payload = jwt.verify(refreshToken, JWT_SECRET);
						if (payload.type === "refresh" && payload.jti) {
							await authRedis.del(`refresh:${payload.jti}`);
							await authRedis.del(`user:${payload.jti.replace("ref:", "")}`);
							await SESSVAR.destroy(payload.jti.replace("ref:", ""));
						}
					} catch (e) {
						// ignore
					}
				}

				// Blacklist access
				const raw = accessToken || ctx.meta.accessTokenRaw;
				if (raw) {
					try {
						const payload = jwt.verify(raw, JWT_SECRET);
						if (payload.type === "access" && payload.jti && payload.exp) {
							const ttlSec = payload.exp - Math.floor(Date.now() / 1000);
							if (ttlSec > 0) {
								await authRedis.set(
									`blacklist:${payload.jti}`,
									"1",
									"EX",
									ttlSec
								);
							}
							await SESSVAR.destroy(payload.jti.replace("acc:", ""));
						}
					} catch (e) {
						// ignore
					}
				}

				// Open event streams were authorised at connect time; end them now
				if (ctx.meta?.user?.userId) ctx.broadcast("sse.disconnectUser", { userId: ctx.meta.user.userId, reason: "logout" });

				return { success: true };
			}
		},

		/**
		 * Logout from ALL devices for this tenant+user.
		 * POST /api/auth/logout-all
		 */
		logoutAll: {
			rest: {
				method: "POST",
				path: "/logout-all"
			},
			meta: {
				scopes: [] // any authenticated user
			},
			async handler(ctx) {
				const user = ctx.meta.user;

				if (!user || !user.userId || !user.tenantId) {
					throw new LogiksError("Unauthorized", 401);
				}

				const tenantId = user.tenantId;
				// Sessions are indexed under the numeric user id (see issueTokensForUser), not the login name
				const userId = user.id ?? user.userId;

				const refreshSetKey = `user_sessions:${tenantId}:${userId}`;
				const refreshJtis = await authRedis.smembers(refreshSetKey);

				if (Array.isArray(refreshJtis) && refreshJtis.length > 0) {
					for (const jti of refreshJtis) {
						await authRedis.del(`refresh:${jti}`);
						await authRedis.del(`user:${jti.replace("ref:", "")}`);
						await SESSVAR.destroy(jti.replace("ref:", ""));
					}
				}

				// Access tokens already issued are stateless and stay valid until they expire, so every token issued
				// up to now is refused from here on (checked in verifyAccessToken)
				await authRedis.set(`revoked_before:${tenantId}:${userId}`, String(Math.floor(Date.now() / 1000)), "EX", ACCESS_TOKEN_TTL);

				// Blacklist current access token
				const raw = ctx.meta.accessTokenRaw || ctx.params.accessToken;
				if (raw) {
					try {
						const payload = jwt.verify(raw, JWT_SECRET);
						if (payload.type === "access" && payload.jti && payload.exp) {
							const ttlSec = payload.exp - Math.floor(Date.now() / 1000);
							if (ttlSec > 0) {
								await authRedis.set(
									`blacklist:${payload.jti}`,
									"1",
									"EX",
									ttlSec
								);
							}
						}
					} catch (e) {
						// ignore
					}
				}

				await authRedis.del(refreshSetKey);

				ctx.broadcast("sse.disconnectUser", { userId: user.userId, reason: "logout" });

				return {
					success: true,
					message: "Logged out from all devices successfully"
				};
			}
		},

		/**
		 * Verify access token (called by API gateway).
		 */
		verifyAccessToken: {
			params: {
				token: "string"
			},
			async handler(ctx) {
				const { token } = ctx.params;
				let payload;

				try {
					payload = jwt.verify(token, JWT_SECRET);
				} catch (err) {
					await log_login_error({
						"guid": "-",
						"userId": "-",
						"geolocation": "0,0"
					}, "VERIFY-TOKEN", "/-", "Invalid token - ACCESS", ctx);
					throw new LogiksError("Invalid token", 401);
				}

				if (payload.type !== "access") {
					await log_login_error({
						"guid": payload.guid,
						"userId": payload.userId,
						"geolocation": payload.geolocation
					}, "VERIFY-TOKEN", "/-", "Invalid token type - ACCESS", ctx);
					throw new LogiksError("Invalid token type", 401);
				}

				if (payload.jti) {
					const blacklisted = await authRedis.get(`blacklist:${payload.jti}`);
					if (blacklisted) {
						await log_login_error({
							"guid": payload.guid,
							"userId": payload.userId,
							"geolocation": payload.geolocation
						}, "VERIFY-TOKEN", "/-", "Revoked token - ACCESS", ctx);
						throw new LogiksError("Token revoked", 401);
					}
				}
				const issuedAt = payload.iat;
				const sessionId = payload.jti.replace("acc:","").replace("ref:","");

				var userData = await authRedis.get(`user:${sessionId}`);
				// The session record is deleted on logout and expires with the refresh token; without it the token is
				// no longer backed by a session (JSON.parse(null) is null, which used to crash the lookups below)
				if (userData === null || userData === undefined) {
					throw new LogiksError("Token revoked", 401);
				}
				try {
					userData = JSON.parse(userData) || {};
				} catch(err) {
					userData = {};
				}

				payload = JSON.parse(await ENCRYPTER.decrypt(payload.payload, JWT_SECRET));

				// "Log out everywhere" refuses every token issued before it, including access tokens still within their expiry
				const revokedBefore = await authRedis.get(`revoked_before:${payload.tenantId || payload.guid}:${payload.id ?? payload.userId}`);
				if (revokedBefore && issuedAt <= Number(revokedBefore)) {
					throw new LogiksError("Token revoked", 401);
				}

				// console.log("XXXXX", payload, sessionId);
				return {
					id: payload.id,
					userId: payload.userId,
					username: payload.username,
					tenantId: payload.tenantId || payload.guid,
					privilege: payload.privilege,
					roles: payload.roles || userData.roles || [],
					scopes: payload.scopes || userData.scopes || [],
					deviceType: payload.deviceType,
					deviceId: payload.deviceId,
					ip: payload.ip,
					sessionId: sessionId,
				};
			}
		},

		//Verify Generated S2S Token for 1 time use
		verifyS2SToken: {
			params: {
				token: "string"
			},
			async handler(ctx) {
				// For S2S token, we might just check against a known list or database
				// Here, we just accept any token for demonstration
				const s2stoken = ctx.params.token;
				const key = `S2STOKENS:${s2stoken}`;

				let stored = await authRedis.get(key);

				try {
					stored = JSON.parse(stored);
				} catch(e) {}

				if (!stored) {
					await log_login_error({
						"guid": "-",
						"userId": "-",
						"geolocation": "0,0"
					}, "VERIFY-TOKEN-S2S", "/-", "Invalid token - S2S", ctx);
					throw new LogiksError(
						"Invalid S2S token",
						401,
						"INVALID_S2S_TOKEN"
					);
				}
				
				// Atomic use counter; the token keeps its original expiry instead of being extended by every use
				const uses = await authRedis.incr(`${key}:uses`);
				if(uses === 1) await authRedis.expire(`${key}:uses`, 300);
				stored.counter = uses;
				if(uses > S2STOKENS_MAX) {
					await authRedis.del(key);
					await authRedis.del(`${key}:uses`);

					await log_login_error({
						"guid": "-",
						"userId": "-",
						"geolocation": "0,0"
					}, "VERIFY-TOKEN-S2S", "/-", "Expired token - S2S", ctx);

					throw new LogiksError(
						"S2S Token can be used only for server-to-server communication for limited API access",
						401,
						"INVALID_S2S_TOKEN"
					);
				}
				
				return stored;
			}
		},

		//Verify Generated TL Token for TLTOKENS_MAX time use and IP match
		verifyTLToken: {
			params: {
				token: "string"
			},
			async handler(ctx) {
				// For S2S token, we might just check against a known list or database
				// Here, we just accept any token for demonstration
				const tltoken = ctx.params.token;
				const key = `TLTOKENS:${tltoken}`;

				let stored = await authRedis.get(key);

				try {
					stored = JSON.parse(stored);
				} catch(e) {}

				if (!stored) {
					await log_login_error({
						"guid": "-",
						"userId": "-",
						"geolocation": "0,0"
					}, "VERIFY-TOKEN-TLT", "/-", "Invalid token - TLT", ctx);

					throw new LogiksError(
						"Invalid TL token",
						401,
						"INVALID_TL_TOKEN"
					);
				}

				if(stored.ip!=ctx.meta.remoteIP) {
					await log_login_error({
						"guid": "-",
						"userId": "-",
						"geolocation": "0,0"
					}, "VERIFY-TOKEN-TLT", "/-", "Invalid IP for the given Token - TLT", ctx);

					throw new LogiksError(
						"Invalid TL token",
						401,
						"INVALID_TL_TOKEN"
					);
				}
				
				// Atomic use counter; the token keeps its original expiry instead of being extended by every use
				const uses = await authRedis.incr(`${key}:uses`);
				if(uses === 1) await authRedis.expire(`${key}:uses`, 300);
				stored.counter = uses;
				if(uses > TLTOKENS_MAX) {
					await authRedis.del(key);
					await authRedis.del(`${key}:uses`);

					await log_login_error({
						"guid": "-",
						"userId": "-",
						"geolocation": "0,0"
					}, "VERIFY-TOKEN-TLT", "/-", "Expired token - TLT", ctx);

					throw new LogiksError(
						"TL Token can be used only for server-to-server communication for limited API access",
						401,
						"INVALID_TL_TOKEN"
					);
				}
				
				return stored;
			}
		},

		getMyInfo: {
			handler: async function(ctx) {
				var userInfo = await authRedis.get(`user:${ctx.meta.sessionId}`);
				try {
					userInfo = JSON.parse(userInfo);
				} catch(e) {
					console.error("Error finding UserInfo");
				}

				return {
					"userId": userInfo["userId"],
					"tenantId": userInfo["tenantId"],
					"guid": userInfo["guid"],
					"name": userInfo["name"],
					"reporting_to": userInfo["reporting_to"],
					"dob": userInfo["dob"],
					"gender": userInfo["gender"],
					"mobile": userInfo["mobile"],
					"email": userInfo["email"],
					"address": userInfo["address"],
					"region": userInfo["region"],
					"country": userInfo["country"],
					"zipcode": userInfo["zipcode"],
				};
			},
		}
	},
	methods: {
		async issueTimeLimitedToken(ctx) {
			// The app comes from the resolved domain, never from a request field
			const appid = ctx.meta.appInfo.appid;
			const sessionId = `${appid}:${appid}:${Date.now()}`;

			const accessJti = `acc:${sessionId}`;
			// const refreshJti = `ref:${sessionId}`;

			const payloadBase = {
				"appId": appid,
				"ip": ctx.meta.remoteIP,
				"deviceType": "tlt"
			};

			const accessToken = jwt.sign(
				{
					type: "access",
					...payloadBase
				},
				JWT_SECRET,
				{
					algorithm: JWT_ALGORITHM,
					expiresIn: ACCESS_TOKEN_TTL,
					jwtid: accessJti
				}
			);

			const tltoken = UNIQUEID.generate(12);

			const tempObj = {
				appId: appid,
				guid: appid,
				userId: "tlt",
				geolocation: ctx.params.geolocation?ctx.params.geolocation:"0,0",
				accessToken: accessToken,
				expiresAt: Date.now() + (ACCESS_TOKEN_TTL * 1000),
				scopes: TLTOKEN_SCOPES,
				ip: ctx.meta.remoteIP,
				deviceType: "tlt",
				counter: 0
			};

			await authRedis.set(
					`TLTOKENS:${tltoken}`,
					JSON.stringify(tempObj),
					"EX",
					300 // 5 minutes
				);
			//log_login(userInfo, loginType, loginURI, loginStatus, ctx)
			await log_login(tempObj, "TLT-GENERATED", "/tltoken", ctx);

			return {
				"status": "success",
				"token_type": "TL",
				"token": tltoken,
				// "accessToken": accessToken,
				"expiresIn": ACCESS_TOKEN_TTL,
				"appid": appid
			}
		},

		async issueS2SToken(ctx, apiInfo) {
			const sessionId = `${ctx.params.appid}:${ctx.params.appid}:${Date.now()}`;

			const accessJti = `acc:${sessionId}`;

			const payloadBase = {
				appId: ctx.params.appid,
				userId: apiInfo.id,
				username: apiInfo.userId,
				tenantId: apiInfo.guid,
				ip: ctx.meta.remoteIP,
				deviceType: "s2s",
				roles: apiInfo.roles || [],
				scopes: apiInfo.scopes || [],
			};

			const accessToken = jwt.sign(
				{
					type: "access",
					...payloadBase
				},
				JWT_SECRET,
				{
					algorithm: JWT_ALGORITHM,
					expiresIn: ACCESS_TOKEN_TTL,
					jwtid: accessJti
				}
			);

			const s2stoken = UNIQUEID.generate(12);

			const tempObj = {
				appId: ctx.params.appid,
				guid: apiInfo.guid,
				userId: apiInfo.userId,
				geolocation: ctx.params.geolocation?ctx.params.geolocation:"0,0",
				accessToken: accessToken,
				expiresAt: Date.now() + (ACCESS_TOKEN_TTL * 1000),
				scopes: S2STOKEN_SCOPES,
				ip: ctx.meta.remoteIP,
				deviceid: ctx.params.deviceid,
				deviceType: "s2s",
				counter: 0
			};

			await authRedis.set(
					`S2STOKENS:${s2stoken}`,
					JSON.stringify(tempObj),
					"EX",
					300 // 5 minutes
				);
			//log_login(userInfo, loginType, loginURI, loginStatus, ctx)
			await log_login(tempObj, "S2ST-GENERATED", "/tltoken", ctx);

			return {
				"status": "success",
				"token_type": "S2S",
				"token": s2stoken,
				// "accessToken": accessToken,
				"expiresIn": ACCESS_TOKEN_TTL,
				"appid": ctx.params.appid
			}
		},
		
		/**
		 * Issue access + refresh token pair & manage Redis indices.
		 */
		async issueTokensForUser(user, ip, deviceType = "web", ctx) {
			//A user record with no id would give a session called "undefined:<time>:web" and a token no request can use
			if(!user || user.id == null || user.userId == null) {
				console.error("issueTokensForUser refused an incomplete user record:", { hasUser: !!user, id: user?.id, userId: user?.userId });
				throw new LogiksError("User record is incomplete, please log in again", 401, "INVALID_USER_RECORD");
			}

			const sessionId = `${user?.id}:${Date.now()}:${deviceType}`;

			const accessJti = `acc:${sessionId}`;
			const refreshJti = `ref:${sessionId}`;

			const payloadBase = {
				appId: ctx.meta.appInfo.appid,
				id: user.id,
				userId: user.userId,
				username: user.name,
				tenantId: user.tenantId,
				guid: user.guid,
				privilege: user.privilege,
				ip,
				deviceType,
				deviceId: ctx.params.deviceid
			};

			const accessToken = jwt.sign(
				{
					type: "access",
					// ...payloadBase
					payload: await ENCRYPTER.encrypt(JSON.stringify(payloadBase), JWT_SECRET)
				},
				JWT_SECRET,
				{
					algorithm: JWT_ALGORITHM,
					expiresIn: ACCESS_TOKEN_TTL,
					jwtid: accessJti
				}
			);

			const refreshToken = jwt.sign(
				{
					type: "refresh",
					// ...payloadBase
					payload: await ENCRYPTER.encrypt(JSON.stringify(payloadBase), JWT_SECRET)
				},
				JWT_SECRET,
				{
					algorithm: JWT_ALGORITHM,
					expiresIn: REFRESH_TOKEN_TTL,
					jwtid: refreshJti
				}
			);

			// Store individual refresh token
			await authRedis.set(
				`refresh:${refreshJti}`,
				JSON.stringify({
					userId: user.id,
					tenantId: user.tenantId,
					deviceType,
					sessionId,
					ip
				}),
				"EX",
				REFRESH_TOKEN_TTL
			);

			await authRedis.set(
				`user:${sessionId}`,
				JSON.stringify(user),
				"EX",
				REFRESH_TOKEN_TTL
			);

			// Index of all refresh tokens per tenant+user
			await authRedis.sadd(
				`user_sessions:${user.tenantId}:${user.id}`,
				refreshJti
			);
			await authRedis.expire(
				`user_sessions:${user.tenantId}:${user.id}`,
				REFRESH_TOKEN_TTL
			);

			return {
				accessToken,
				refreshToken,
				tokenType: "Bearer",
				expiresIn: ACCESS_TOKEN_TTL,
				// user: {
				// 	id: user.id,
				// 	userId: user.userId,
				// 	username: user.username,
				// 	tenantId: user.tenantId,
				// 	roles: user.roles || [],
				// 	scopes: user.scopes || []
				// }
			};
		}
	}
};


async function generateUserMap(userInfo, geolocation, geoIP, appid) {
	return {
		id: userInfo.id,
		userId: userInfo.userid,
		tenantId: userInfo.guid,
		guid: userInfo.guid,
		name: userInfo.name,
		reporting_to: userInfo.reporting_to,
		dob: `${userInfo.dob || ""}`.split("T")[0],
		gender: userInfo.gender,
		mobile: userInfo.mobile,
		email: userInfo.email,
		address: userInfo.address,
		region: userInfo.region,
		country: userInfo.country,
		zipcode: userInfo.zipcode,
		roles: userInfo.roles_list,
		scopes: userInfo.scopes,//["tenant-1:orders:read", "tenant-1:orders:write", "tenant-1:docs:read"],
		group: {
			id: userInfo.groupid,
			name: userInfo.group_name,
			manager: userInfo.group_manager,
			parent: userInfo.group_parent,
			phone: userInfo.group_phone,
			email: userInfo.group_email,
			branch: userInfo.group_branch,
			area: userInfo.group_area,
			region: userInfo.group_region,
			state: userInfo.group_state,
			zone: userInfo.group_zone,
			country: userInfo.group_country
		},
		privilege: userInfo.privilege_name,
		privilege_details: {
			id: userInfo.privilegeid,
			name: userInfo.privilege_name,
			hash: ENCRYPTER.generateHash(`${userInfo.privilegeid}_${userInfo.privilege_name}`)
		},
		access: {
			id: userInfo.accessid,
			name: userInfo.access_name,
			sites: (!userInfo.scope_sites || userInfo.scope_sites=="*")? [appid]: String(userInfo.scope_sites).split(",")
		},
		privacy: userInfo.privacy,
		security_policy: userInfo.security_policy,
		avatar: await USERS.getUserAvatar(userInfo.avatar, userInfo.avatar_type),
		timestamp: moment().format("YYYY-MM-DD HH:mm:ss"),
		geolocation: geolocation,
		geoip: geoIP
	};
}

// Values from the client that end up in log tables: control characters removed, markup characters neutralised, length capped
function cleanLogText(value, max = 255) {
	if(value === undefined || value === null) return value;
	return String(value).replace(/[\u0000-\u001f\u007f]/g, " ").replace(/</g, "&lt;").replace(/>/g, "&gt;").substring(0, max);
}

async function log_login(userInfo, loginType, loginURI, ctx) {
	const dated = moment().format("YYYY-MM-DD HH:mm:ss");
	var userAgent = ctx.meta.headers["user-agent"];

	var createData = {
		"appid": ctx.meta.appInfo.appid, 
		"guid": userInfo.guid,
		"loginid": userInfo.userId || userInfo.userid, 
		"event_type": loginType, 
		"geolocation": userInfo.geolocation, 
		"uri": loginURI, 
		"client_ip": ctx.meta.remoteIP, 
		"server_ip": ctx.meta.serverIP || "0.0.0.0", 
		"host": ctx.meta.serverHost || "-", 
		"user_agent": cleanLogText(userAgent) || "-", 
		"device_fingerprint": cleanLogText(ctx.params.deviceid) || "-", 
		"medium": ctx.params.device || "api", 
		"reason": "LOGIN", 
		"status": "SUCCESS",
		"timestamp": dated, 
        "created_on": dated,
        "created_by": userInfo.userId,
        "edited_on": dated,
        "edited_by": userInfo.userId,
	};

	// console.log("LOG_LOGIN", createData);
	// CONFIG.log_sql = true;
	var a = await _DB.db_insertQ1("logdb", "log_logins", createData);

	await _DB.db_updateQ("appdb", "lgks_users", {
		last_login: dated,
		last_login_ip: ctx.meta.remoteIP
	}, {
		"userid": userInfo.userId
	});
	
	return;
}

async function log_login_error(userInfo, loginType, loginURI, errorMessage, ctx) {
	const dated = moment().format("YYYY-MM-DD HH:mm:ss");
	var userAgent = ctx.meta.headers["user-agent"];

	var createData = {
		"appid": ctx.meta.appInfo.appid, 
		"guid": userInfo.guid?userInfo.guid:"-",
		"loginid": cleanLogText(userInfo.userId), 
		"event_type": `ERROR-${loginType}`, 
		"geolocation": userInfo.geolocation, 
		"uri": loginURI, 
		"host": ctx.meta.serverHost, 
		"client_ip": ctx.meta.remoteIP, 
		"server_ip": ctx.meta.serverIP || "0.0.0.0", 
		"user_agent": cleanLogText(userAgent) || "-", 
		"device_fingerprint": cleanLogText(ctx.params.deviceid) || "-", 
		"medium": ctx.params.device?ctx.params.device:"api", 
		"reason": errorMessage, 
		"status": "ERROR", 
		"timestamp": dated, 
        "created_on": dated,
        "created_by": userInfo.userId,
        "edited_on": dated,
        "edited_by": userInfo.userId,
	};

	// console.log("LOG_LOGIN_ERROR", createData);
	// CONFIG.log_sql = true;
	var a = await _DB.db_insertQ1("logdb", "log_logins", createData);

	return;
}

async function check_log_device(userInfo, ctx) {
	if(ctx?.params?.deviceType=="web" || ctx?.params?.deviceType=="api") return true;
	
	const dated = moment().format("YYYY-MM-DD HH:mm:ss");
	const geolocation = ctx.params.geolocation?ctx.params.geolocation:"0,0";
	const deviceId = ctx.params.deviceid?ctx.params.deviceid:"";
	const DEVICE_LOCK_ENABLED = CONFIG?.security?.device_lock_enabled || (await CTRLCENTER.getControl("SYSTEM.DEVICE_LOCK_ENABLED", "false")==="true"?true:false);
	//devmodel
	//devos
	if(!deviceId) {
		if(DEVICE_LOCK_ENABLED) {
			await log_login_error({
				"guid": userInfo.guid,
				"userId": userInfo.userId, 
				"geolocation": geolocation
			}, "USER-LOGIN", "/login", "DeviceID Missing cannot proceed", ctx);
			throw new LogiksError("DeviceID Missing cannot proceed", 401);
		}
	}

	var createData = {
		"appid": ctx.meta.appInfo.appid, 
		"guid": userInfo.guid?userInfo.guid:"-",
		"userid": userInfo.userId, 
		"device_uuid": deviceId, 
		"device_type": ctx?.params?.deviceType || "web",
		"device_model": ctx?.params?.devmodel || "-",
		"os_version": ctx?.params?.devos || "-",
		"ip_address": ctx.meta.remoteIP,
		"geolocation": geolocation, 
		"is_active": "true",
		"lock_status": "ALLOWED",//LOCKED, ALLOWED, PENDING_APPROVAL
		"last_accessed": dated,
		"access_count": 1,
        "created_on": dated,
        "created_by": userInfo.userId,
        "edited_on": dated,
        "edited_by": userInfo.userId,
	};

	var deviceData = await _DB.db_selectQ("logdb", "log_devices", "*", {
		"blocked": "false",
		"is_active": "true",
		// "device_uuid": deviceId, 
		"userid": userInfo.userId, 
		"appid": ctx.meta.appInfo.appid, 
		"guid": userInfo.guid?userInfo.guid:"-",
	}, {}, " ORDER BY id DESC LIMIT 1");

	if(deviceData && deviceData.results?.length>0) {
		if(DEVICE_LOCK_ENABLED) {
			if(deviceData.results[0].device_uuid!=deviceId) {
				await log_login_error({
					"guid": userInfo.guid,
					"userId": userInfo.userId, 
					"geolocation": geolocation
				}, "USER-LOGIN", "/login", "DeviceID Changed, please contact admin", ctx);
				throw new LogiksError("DeviceID Changed, please contact admin", 401);
			}
		}
		if(deviceData.results[0].lock_status=="LOCKED") {
			await log_login_error({
				"guid": userInfo.guid,
				"userId": userInfo.userId, 
				"geolocation": geolocation
			}, "USER-LOGIN", "/login", "Device is Locked, use other device", ctx);
			throw new LogiksError("Device is Locked, use other device", 401);
		}
		if(deviceData.results[0].lock_status=="PENDING_APPROVAL") {
			await log_login_error({
				"guid": userInfo.guid,
				"userId": userInfo.userId, 
				"geolocation": geolocation
			}, "USER-LOGIN", "/login", "Device is not yet approved, please contact admin", ctx);
			throw new LogiksError("Device is not yet approved, please contact admin", 401);
		}
		
		// Object form, so geolocation and IP are bound values and never part of the SQL text
		var a = await _DB.db_updateQ("logdb", "log_devices", {
			access_count: (parseInt(deviceData.results[0].access_count) || 0) + 1,
			last_accessed: dated,
			geolocation: geolocation,
			ip_address: ctx.meta.remoteIP
		}, {
			id: deviceData.results[0].id
		});
		// console.log("UPDATED", a);
	} else {
		var a = await _DB.db_insertQ1("logdb", "log_devices", createData);
		// console.log("INSERT", a);
	}

	return true;
}

async function check_geofencing(userInfo, geolocation, ctx) {
	const GEOFENCES_ENABLED = CONFIG?.security?.geofences_enabled || (await CTRLCENTER.getControl("SYSTEM.GEOFENCES_ENABLED", "false")==="true"?true:false);
	if(!GEOFENCES_ENABLED) return true;

	if(geolocation=="0,0") {
		await log_login_error({
			"guid": userInfo.guid,
			"userId": userInfo.userId || userInfo.userid,
			"geolocation": geolocation
		}, "USER-LOGIN", "/login", "Geolocation mandatory for proceeding with login", ctx);
		throw new LogiksError("Geolocation mandatory for proceeding with login", 401);
	}

	let allFences, inside;
	try {
		allFences = await GEOFENCES.listGeofences(userInfo.guid, geolocation, "general", 1);
		// No premises configured for this tenant -> nothing to enforce
		if(!allFences || allFences.length <= 0) return true;

		inside = await GEOFENCES.findGeofence(userInfo.guid, geolocation, "general", "polygon", 1);
		if(!inside || inside.length <= 0) inside = await GEOFENCES.findGeofence(userInfo.guid, geolocation, "general", "circular", 1);
	} catch(e) {
		// malformed geolocation or lookup failure: fail closed
		return false;
	}

	return !!(inside && inside.length > 0);
}