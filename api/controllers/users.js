/*
 * Users Controller
 * 
 * */

const crypto = require("crypto");
const { TOTP } = require("totp-generator");

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const OTP_MAX_ATTEMPTS = 5;

// Authenticator apps normally use SHA-1 with a 30 second period. The defaults below are the original ones; set
// mfa.totp_algorithm = "SHA-1" and mfa.totp_period = 30 in config.json to match a standard authenticator app.
function totpAlgorithm() { return (CONFIG.mfa && CONFIG.mfa.totp_algorithm) || "SHA-512"; }
function totpPeriod() { return Number(CONFIG.mfa && CONFIG.mfa.totp_period) || 60; }

function randomBase32Secret(bytes = 20) {
    const buf = crypto.randomBytes(bytes);
    let bits = "", out = "";
    for(const b of buf) bits += b.toString(2).padStart(8, "0");
    for(let i = 0; i + 5 <= bits.length; i += 5) out += BASE32_ALPHABET[parseInt(bits.substr(i, 5), 2)];
    return out;
}

function randomDigits(length = 6) {
    return String(crypto.randomInt(0, Math.pow(10, length))).padStart(length, "0");
}

function safeEqual(a, b) {
    // a missing value must never compare equal to anything (String(undefined) would match the text "undefined")
    if (a === null || a === undefined || b === null || b === undefined) return false;

    const x = Buffer.from(String(a)), y = Buffer.from(String(b));
    return x.length === y.length && crypto.timingSafeEqual(x, y);
}
const { diff } = require("deep-diff");

module.exports = {

    initialize: function() {
        // console.log("\x1b[36m%s\x1b[0m","Users System Initialized");
        return true; //Public Controller
    },

    listUsers: async function(whereCond, callback) {
        if(whereCond==null) whereCond = {};
        const userInfo = await  _DB.db_selectQ("appdb", "lgks_users", "*", whereCond, {});
        return userInfo?.results;
    },

    findOrCreateFederatedUser: async function(federatedData, federatedSource) {
        const guid = await TENANT.resolveSSOTenant(federatedData.tenantid, federatedSource);
        
        return USERS.getUserInfo(federatedData.userid, {guid: guid}).then(async (userInfo)=>{
            if(userInfo) {
                //User Exists, just return the info
                const federatedDataMapped = {
                    "id": userInfo.id,
                    "name": federatedData.displayname || federatedData.userid,
                    "email": federatedData.email || "",
                    "mobile": federatedData.mobile || "",
                    "designation": federatedData.designation || "",
                    "department": federatedData.department || "",
                    "company": federatedData.company || "",
                    "office": federatedData.office || "",
                    "reporting_to": federatedData.reporting_to || "",
                    "gender": federatedData.gender || "male",
                    "address": federatedData.address || "",
                    "region": federatedData.region || "",
                    "country": federatedData.country || "IN",
                    "zipcode": federatedData.zipcode || "",
                };
                if(federatedData.dob) federatedDataMapped.dob = moment(federatedData.dob).format("YYYY-MM-DD");
                if(federatedData.doj) federatedDataMapped.doj = moment(federatedData.doj).format("YYYY-MM-DD");

                const cols = Object.keys(userInfo);
                const toUpdate = {};
                for (var i = cols.length - 1; i >= 0; i--) {
                    if(federatedDataMapped[cols[i]] && federatedDataMapped[cols[i]]!=userInfo[cols[i]] ) {
                        toUpdate[cols[i]] = federatedDataMapped[cols[i]];

                        if(userInfo[cols[i]]) userInfo[cols[i]] = federatedDataMapped[cols[i]];
                    }
                }
                
                if(Object.keys(toUpdate).length>0) {
                    toUpdate['edited_on'] = moment().format("YYYY-MM-DD HH:mm:ss");
                    toUpdate["edited_by"] =  "fedauth";
                    await _DB.db_updateQ("appdb", "lgks_users", toUpdate, {"id": userInfo.id});
                }

                return userInfo;
            } else {
                //Create New User
                var newUserData = {
                    "guid": guid,
                    "userid": federatedData.userid,
                    "pwd": "",
                    "name": federatedData.displayname || federatedData.userid,
                    "email": federatedData.email || "",
                    "mobile": federatedData.mobile || "",
                    "privilegeid": federatedData.privilegeid || 10, //Default to normal user
                    "accessid": federatedData.accessid || 1, //Default to normal access
                    "groupid": federatedData.groupid || 1,
                    "roles": federatedData.roles ? federatedData.roles.join(",") : "",

                    "department": federatedData.department || "-",
                    "designation": federatedData.designation || "-",
                    "office": federatedData.office || "",
                    "company": federatedData.company || guid || "",
                    
                    "reporting_to": federatedData.reporting_to || "",
                    "hr_manager": federatedData.hr_manager || "",
                    "dob": federatedData.dob || "0000-00-00",
                    "gender": federatedData.gender || "male",

                    "address": federatedData.address || "",
                    "region": federatedData.region || "",
                    "country": federatedData.country || "IN",
                    "zipcode": federatedData.zipcode || "",
                    
                    "avatar_type": federatedData.avatar_type || "gravatar",
                    "avatar": federatedData.email || "",

                    "remarks": "",
                    "vcode": "",//Verification code for email or mobile verification
                    "mauth": "",
                    "refid": "",//Used during registration or for linking accounts

                    "expires": moment().add(6, 'months').format("YYYY-MM-DD HH:mm:ss"),

                    "tags": "federated,azuread_user",
                    "privacy": "protected",
                    "security_policy": "closed",

                    "blocked": "false",
                    "created_on": moment().format("YYYY-MM-DD HH:mm:ss"),
                    "created_by": "system",
                    "edited_on": moment().format("YYYY-MM-DD HH:mm:ss"),
                    "edited_by": "system",
                };

                var insertResult = await _DB.db_insertQ1("appdb", "lgks_users", newUserData);
                if(insertResult && insertResult.insertId) {
                    return USERS.getUserInfo(federatedData.userid, {guid: guid});
                } else {
                    return false;
                }
            }
        });
    },

    getUserInfo: async function(userid, where = {}, more = false, callback) {
        if(!where) where = {};
        where.userid = userid;

        if(more===true) {
            // where["lgks_users.blocked"] = "RAW";
            // where["lgks_privileges.blocked"] = "RAW";
            where["lgks_users.privilegeid=lgks_privileges.id"] = "RAW";
            where["lgks_users.accessid=lgks_access.id"] = "RAW";
            
            var userInfo = await _DB.db_selectQ("appdb", 
                "lgks_users JOIN lgks_privileges ON lgks_privileges.id = lgks_users.privilegeid JOIN lgks_access ON lgks_access.id = lgks_users.accessid LEFT JOIN lgks_users_group ON lgks_users_group.id = lgks_users.groupid", 
                "lgks_privileges.name as privilege_name, lgks_access.name as access_name, lgks_access.sites as scope_sites, lgks_users_group.*, lgks_users.*, lgks_users.userid as userId, lgks_users.edited_on as last_updated",
                where, {});
            if(!userInfo || !userInfo?.results || userInfo.results.length<=0) return false;

            //A JOIN comes back from the driver with table-prefixed keys ("lgks_users.id"), but everything below, and every caller,
            //reads plain keys. Later columns win, as in a plain SELECT, so lgks_users.* overrides the group columns before it.
            userInfo = USERS.flattenJoinedRow(userInfo.results[0]);

            try {
                if(userInfo.roles.substr(0,1)=="{") userInfo.roles = JSON.parse(userInfo.roles);
                else {
                    userInfo.roles = userInfo.roles.split(",");
                }

                const userRoles = await _DB.db_selectQ("appdb", "lgks_roles", "*", {
                    "blocked": "false",
                    "guid": [["global", userInfo.guid], "IN"],
                    "id": [userInfo.roles, "IN"]
                }, {});
                if(!userRoles.results) userRoles.results = [];

                userInfo.roles_list = userRoles.results.map(a=>a.name);
            } catch(e) {
                userInfo.roles = [];
                userInfo.roles_list = [];
            }

            userInfo.scopes = await USERS.getUserScopes(userInfo.guid, userInfo.userid);

            delete userInfo.pwd;
            delete userInfo.pwd_salt;

            return userInfo;
        } else {
            var userInfo = await _DB.db_selectQ("appdb", "lgks_users", "*, edited_on as last_updated", where,{});
            if(!userInfo || !userInfo?.results || userInfo.results.length<=0) return false;

            userInfo = userInfo.results[0];
            delete userInfo.pwd;
            delete userInfo.pwd_salt;

            return userInfo;
        }
    },

    //{"lgks_users.id": 1, "lgks_users_group.id": 2} -> {id: 2}... later keys win, like duplicate column names in a plain SELECT
    flattenJoinedRow: function(row) {
        const flat = {};
        for (const [key, value] of Object.entries(row || {})) {
            flat[key.slice(key.lastIndexOf(".") + 1)] = value;
        }
        return flat;
    },

    //Data scopes of a user as {scopeid: value}, from lgks_scopes (global and the user's tenant)
    getUserScopes: async function(guid, userid) {
        const scopes = {};

        try {
            const userScopes = await _DB.db_selectQ("appdb", "lgks_scopes", "scopeid, scopes", {
                "blocked": "false",
                "guid": [["global", guid], "IN"],
                "users": userid,
            }, {});

            _.each(userScopes?.results || [], function(row) {
                try {
                    scopes[row.scopeid] = JSON.parse(row.scopes);
                } catch(e) {
                }
            });
        } catch(e) {
            console.error("User scopes could not be loaded", e.message);
        }

        return scopes;
    },

    verifyUser: async function(userid, password, appId) {
        // console.log("verifyUser", userid, password);
        // CONFIG.log_sql = true;

        var userInfo = await _DB.db_selectQ("appdb", 
            "lgks_users JOIN lgks_privileges ON lgks_privileges.id = lgks_users.privilegeid JOIN lgks_access ON lgks_access.id = lgks_users.accessid LEFT JOIN lgks_users_group ON lgks_users_group.id = lgks_users.groupid", 
            //"lgks_users,lgks_privileges,lgks_access LEFT JOIN lgks_users_group ON lgks_users_group.id = lgks_users.groupid", 
            "lgks_privileges.name as privilege_name, lgks_access.name as access_name, lgks_access.sites as scope_sites, lgks_users.*, lgks_users.userid as userId,lgks_users_group.group_parent,lgks_users_group.group_name,lgks_users_group.group_manager,lgks_users_group.group_phone,lgks_users_group.group_email,lgks_users_group.group_branch,lgks_users_group.group_area,lgks_users_group.group_region,lgks_users_group.group_state,lgks_users_group.group_zone,lgks_users_group.group_country,lgks_users_group.group_descs", {
                "userid": userid,
                "lgks_users.blocked": 'false',
                "lgks_privileges.blocked": 'false',
                "(lgks_access.sites='*' OR FIND_IN_SET(?, lgks_access.sites))": "RAW",
            },{appId},null,null, true);
        if(!userInfo || !userInfo?.results || userInfo.results.length<=0) return false;
        
        userInfo = userInfo.results[0];
        // console.log("userInfo-1", userInfo);

        //Assuming hashed password from the frontend
        // var encrypted_password = ENCRYPTER.generateHash();
        const passwordCheck = await ENCRYPTER.verifyPassword(password, userInfo.pwd);
        const isValid = passwordCheck.valid;
        if(isValid) {
            // An old sha1 hash is replaced with a bcrypt one now that the password is known to be right
            if(passwordCheck.needsUpgrade) {
                ENCRYPTER.hashPassword(password).then(newHash => _DB.db_updateQ("appdb", "lgks_users", { pwd: newHash }, { id: userInfo.id, userid: userInfo.userId }))
                    .catch(e => console.error("Password hash upgrade failed", e.message));
            }

            try {
                if(userInfo.roles.substr(0,1)=="{") userInfo.roles = JSON.parse(userInfo.roles);
                else {
                    userInfo.roles = userInfo.roles.split(",");
                }

                const userRoles = await _DB.db_selectQ("appdb", "lgks_roles", "*", {
                    "blocked": "false",
                    "guid": [["global", userInfo.guid], "IN"],
                    "id": [userInfo.roles, "IN"]
                }, {});
                if(!userRoles.results) userRoles.results = [];

                userInfo.roles_list = userRoles.results.map(a=>a.name);
            } catch(e) {
                userInfo.roles = [];
                userInfo.roles_list = [];
            }

            userInfo.scopes = await USERS.getUserScopes(userInfo.guid, userInfo.userid);

            delete userInfo.pwd;
            delete userInfo.pwd_salt;
            
            return userInfo;
        } else {
            return false;
        }
    },

    //Assuming hashed password from the frontend, so password = sha1 of user's actual password
    //oldPassword: pass it for self-service changes so the current password is checked first; leave it null only for
    //admin-initiated resets
    updateUserPassword: async function(guid, userid, password, oldPassword = null) {
        if(oldPassword !== null) {
            const current = await _DB.db_selectQ("appdb", "lgks_users", "pwd", {
                "guid": guid,
                "userid": userid,
                "blocked": "false",
            }, {});
            const storedHash = current?.results?.[0]?.pwd;
            if(!storedHash || !((await ENCRYPTER.verifyPassword(oldPassword, storedHash)).valid)) {
                throw new LogiksError("Current password is incorrect", 401, "INVALID_PASSWORD");
            }
        }

        var encrypted_password = await ENCRYPTER.hashPassword(password);
        var dated = moment().format("YYYY-MM-DD HH:mm:ss");

        var updateData = {
            "edited_on": dated,
            "edited_by": oldPassword !== null ? userid : "admin"
        }

        updateData.pwd = encrypted_password;

        var result = await _DB.db_updateQ("appdb", "lgks_users", updateData, {
            "guid": guid,
            "userid": userid,
        });

        return result;
    },

    getUserAvatar: async function(avatar, avatar_type) {
        return "";
    },

    getUserData: async function(sessionId, ctx) {
        if(sessionId) {
            var userInfo = await _CACHE.fetchDataSync(`user:${sessionId}`);
            return userInfo;
        } else {
            var userInfo = await _CACHE.fetchDataSync(`user:${ctx?.meta?.sessionId}`);
            try {
                return JSON.parse(userInfo);
            } catch(e) {
                return false;
            }
        }
    },

    hasMFA: async function(guid, userid) {
        //mfa_type,mfa_code,mfa_expires,mfa_xtras_1,mfa_xtras_2,mfa_xtras_3
        var mfaInfo = await _DB.db_selectQ("appdb", "lgks_mfa", "*", {
            "guid": [["global", guid], "IN"],
            "userid": userid,
            "blocked": 'false',
        }, {});
        if(!mfaInfo || !mfaInfo?.results || mfaInfo.results.length<=0) return false;
        
        mfaInfo = mfaInfo.results[0];
        mfaInfo.mfa_code = ENCRYPTER.unprotect(mfaInfo.mfa_code);
        return mfaInfo;
    },

    generateMFASecret: function(guid, userid, mfaType = false) {
        _DB.db_insertQ1("appdb", "lgks_mfa", {
            "guid": guid,
            "userid": userid,
            "mfa_type": mfaType || CONFIG.mfa.mfa_default_type || "totp",
            "mfa_code": ENCRYPTER.protect(randomBase32Secret()), //Stored encrypted. You can also use any random string generator or OTP generator library
            "mfa_expires": moment().add(1, 'year').format("YYYY-MM-DD HH:mm:ss"),
            "mfa_xtras_1": "email", //mfa_xtras_1 can be used to store the preferred delivery method like email, sms, whatsapp etc.
            "mfa_xtras_2": "", //mfa_xtras_2 can be used to store the destination address like email id or mobile number
            "mfa_xtras_3": "",
            "created_on": moment().format("YYYY-MM-DD HH:mm:ss"),
            "created_by": userid,
            "edited_on": moment().format("YYYY-MM-DD HH:mm:ss"),
            "edited_by": userid,
        });
    },

    generateTOTPCode: async function(guid, userid, userInfo, remoteIP, deviceType, geolocation) {
        const mfainfo = await USERS.hasMFA(guid, userid);
        if(!mfainfo) return false;
        
        const otpIdentifier = MISC.generateUUID("",4);
        const otpKey = `otp:${otpIdentifier}`;

        switch(mfainfo.mfa_type) {
            case "totp":
                var expires_in = Math.max(totpPeriod(), 60); // Store OTP in cache for at least a minute
                var mfa_expires = moment().add(expires_in, 'seconds').format("YYYY-MM-DD HH:mm:ss");
                const mfa_code = mfainfo.mfa_code; //This is the secret key stored in the database for the user, eg. "JBSWY3DPEHPK3PXP"
                const newOTP = await TOTP.generate(mfa_code, {
                        digits: CONFIG.mfa.mfa_length || 6,
                        algorithm: totpAlgorithm(),
                        period: totpPeriod(),
                        timestamp: Date.now(),
                    })
                var otpCode = newOTP.otp;//newOTP.expires
                // console.log(`Generated OTP: ${otp}`);
                // console.log(`Expires at: ${new Date(expires * 1000)}`);
                _CACHE.storeDataEx(otpKey, { otp: otpCode, deviceType, user: userInfo, remoteIP, mfainfo }, expires_in); // Store OTP in cache with expires_in seconds TTL

                return {"identifier": otpIdentifier, "expires": mfa_expires};
            break;

            case "otp":
                var expires_in = 300; // Store OTP in cache with 5 minutes TTL
                var mfa_expires = moment().add(expires_in, 'seconds').format("YYYY-MM-DD HH:mm:ss");
                var otpCode = randomDigits(CONFIG.mfa.mfa_length || 6);
                _CACHE.storeDataEx(otpKey, { otp: otpCode, deviceType, user: userInfo, remoteIP, mfainfo }, expires_in); // Store OTP in cache with expires_in seconds TTL

                // Delivery channel is mfa_xtras_1 (email, sms, whatsapp); the destination is mfa_xtras_2, or the user's own email / mobile
                const channel = mfainfo.mfa_xtras_1 || "email";
                const destination = mfainfo.mfa_xtras_2 || (channel === "email" ? userInfo.email : userInfo.mobile);
                if(!destination) {
                    console.error(`MFA: no ${channel} destination for ${userid}, code not sent`);
                    await _CACHE.deleteKey(otpKey);
                    return false;
                }

                let sent = false;
                try {
                    sent = await MESSAGING.sendMessage(channel, {
                        sendTo: destination,
                        send_to: destination,
                        subject: "Your verification code",
                        body: `Your verification code is ${otpCode}. It expires in ${Math.round(expires_in / 60)} minutes. If you did not try to sign in, ignore this message.`
                    }, { meta: { user: { guid: guid, userId: userid } } });
                } catch(e) {
                    console.error("MFA: sending the code failed", e.message);
                }
                if(!sent) {
                    await _CACHE.deleteKey(otpKey);
                    return false;
                }
                return {"identifier": otpIdentifier, "expires": mfa_expires};
            break;

            default:
                return false;
        }
    },

    // Returns the user the OTP was issued for, or false. One-shot: a correct code is consumed, and the
    // identifier is burned after OTP_MAX_ATTEMPTS wrong tries.
    valiateOTPCode: async function(otpIdentifier, otpCode) {
        if(!otpIdentifier || !otpCode) return false;

        const otpKey = `otp:${otpIdentifier}`;
        const otpData = await _CACHE.fetchDataSync(otpKey);
        if(!otpData || !otpData.mfainfo) return false;

        const redis = _CACHE.getRedisInstance();
        const tries = await redis.incr(`${otpKey}:tries`);
        if(tries === 1) await redis.expire(`${otpKey}:tries`, 600);
        if(tries > OTP_MAX_ATTEMPTS) {
            await _CACHE.deleteKey(otpKey);
            return false;
        }

        const { mfainfo, user } = otpData;
        var valid = false;

        switch(mfainfo.mfa_type) {
            case "totp":
                // Same parameters as generateTOTPCode; accept one period either side for clock skew
                const period = totpPeriod();
                for(const offset of [0, -1, 1]) {
                    const expected = await TOTP.generate(mfainfo.mfa_code, {
                            digits: CONFIG.mfa.mfa_length || 6,
                            algorithm: totpAlgorithm(),
                            period: period,
                            timestamp: Date.now() + offset * period * 1000,
                        });
                    if(safeEqual(expected.otp, otpCode)) valid = true;
                }
            break;

            case "otp":
                valid = safeEqual(otpData.otp, otpCode);
            break;

            default:
                valid = false;
        }

        if(!valid) return false;

        await _CACHE.deleteKey(otpKey);
        await _CACHE.deleteKey(`${otpKey}:tries`);
        return user;
    }
}
