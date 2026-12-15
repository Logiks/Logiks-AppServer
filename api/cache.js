/*
 * caching functions
 * 
 * */

const ioredis = require("ioredis");
const os = require("os");
var redis = null;

//LocalStore stores and retrives various key data and uses redis as the backend to handle persistance
//This is purgable data holder and should not be used to store long term data as every data stored here may be purged

let CACHESTORE_MAP = null;
let CACHESTORE_MAP_KEY = null;
let CACHESTORE_SAVE_PERIOD = 0;

//Redis problems repeat on every retry/command; each kind is logged at most once per interval (see log_throttled)
let _redisWasDown = false;
function logThrottled(kind, ...args) {
    log_throttled("cache:" + kind, ...args);
}

//Called when a cache command is skipped because Redis is not connected
function notReady(op, cacheKey) {
    logThrottled("notready", "\x1b[31m%s\x1b[0m", `CACHE Redis not ready (status: ${redis ? redis.status : "not initialized"}) - ${op} skipped${cacheKey ? ` for '${cacheKey}'` : ""}; falling back to defaults`);
}

/*
 * Cache Storage Controls all the Caching Functionality. It helps speed up fetching various cached data directly
 * using indexes. This is important as REDIS Cache forms the core to our speed
 * 
 * */
module.exports = {

    initialize : async function() {
        redis = new ioredis(CONFIG.cache);

        //Single owner of Redis connection logging (the rate limiter shares this instance)
        redis.on("error", (err) => {
            _redisWasDown = true;
            logThrottled("error", "\x1b[31m%s\x1b[0m", `CACHE Redis error: ${err && err.message ? err.message : err}`);
        });
        redis.on("ready", () => {
            if (_redisWasDown) {
                _redisWasDown = false;
                console.warn("\x1b[32m%s\x1b[0m", "CACHE Redis connection restored");
            }
        });

        let waited = 0;
        while(redis.status!="ready") {
            if (waited > 0 && waited % 5000 === 0) {
                console.error("\x1b[31m%s\x1b[0m", `CACHE Waiting for Redis (status: ${redis.status}) for ${waited / 1000}s - check CONFIG.cache host/port/credentials`);
            }
            await sleep(500);
            waited += 500;
        }

        log_boot("\x1b[36m%s\x1b[0m","CACHE Initialized");

        const nodeID = process.env.SERVER_ID || os.hostname();
		CACHESTORE_MAP_KEY = `CACHESTORE:${nodeID}`;

		CACHESTORE_MAP = await _CACHE.fetchDataSync(CACHESTORE_MAP_KEY, {});

		if(!CACHESTORE_MAP) CACHESTORE_MAP = {};

		if(CACHESTORE_SAVE_PERIOD>0) {
			setInterval(function() {
				_CACHE.storeData(CACHESTORE_MAP_KEY, CACHESTORE_MAP);
			}, CACHESTORE_SAVE_PERIOD);//Auto Save
		}

        log_boot("\x1b[36m%s\x1b[0m","CacheStore Initialized");
    },

    //All Redis functions
    getRedisInstance : function() {
        return redis;
    },

    cacheStatus : function() {
        return redis.status;
    },

    storeData : function(cacheKey, data) {
        if (redis.status != "ready") { notReady("store", cacheKey); return data; }
        
        if (typeof data == "object") data = JSON.stringify(data);
        redis.set(cacheKey, data).catch((err) => logThrottled("set", "\x1b[31m%s\x1b[0m", `CACHE Redis set failed for '${cacheKey}': ${err.message}`));
        return data;
    },

    storeDataEx : async function(cacheKey, data, expires, notExists = false) {
        if (redis.status != "ready") { notReady("store", cacheKey); return data; }

        if (typeof data == "object") data = JSON.stringify(data);
        
        if(notExists)
            return await redis.set(cacheKey, data, "NX", "EX", expires);//In Seconds
        else
            return await redis.set(cacheKey, data, "EX", expires);//In Seconds
    },

    fetchData : function(cacheKey, callback, defaultData = false) {

        if (redis.status != "ready") {
            notReady("fetch", cacheKey);
            callback(defaultData, "error");
            return;
        }
        var cacheObj = this;
        var result = false;

        redis.get(cacheKey).then(function (result) {
            //"null" is what a null default used to leave behind; it is a miss, not a value
            if (result === "null") result = null;
            if (result == null) {
                //A null default means "no value": nothing to remember, and storing it would cache the string "null"
                result = defaultData == null ? defaultData : cacheObj.storeData(cacheKey, defaultData);
            }

            if (typeof result == "string") {
                try {
                    var resultJSON = JSON.parse(result);
                    if (resultJSON != null) {
                        result = resultJSON;
                    }
                } catch (e) {

                }
            }

            callback(result);
        }).catch(function (err) {
            logThrottled("get", "\x1b[31m%s\x1b[0m", `CACHE Redis get failed for '${cacheKey}': ${err.message}`);
            callback(defaultData, "error");
        });
    },

    fetchDataSync : async function(cacheKey, defaultData = false) {
        if (redis.status != "ready") {
            notReady("fetch", cacheKey);
            return defaultData;
        }
        var cacheObj = this;

        var result = await redis.get(cacheKey);

        //"null" is what a null default used to leave behind; it is a miss, not a value
        if (result === "null") result = null;
        if (result == null) {
            //A null default means "no value": nothing to remember, and storing it would cache the string "null"
            result = defaultData == null ? defaultData : cacheObj.storeData(cacheKey, defaultData);
        }

        if (typeof result == "string") {
            try {
                var resultJSON = JSON.parse(result);
                if (resultJSON != null) {
                    result = resultJSON;
                }
            } catch (e) {

            }
        }

        return result
    },

    extendKey: async function(cacheKey, expires) {
        return redis.expire(cacheKey, expires);
    }, 

    deleteKey: async function(cacheKey) {
        // clearCache(cacheKey);
        return await redis.del(cacheKey);
    },

    //Promise-based; a callback is still honoured for older callers
    listCacheKeys : function(pattern, callback) {
        if(pattern==null) pattern = "*";

        return redis.keys(pattern).then(function (keys) {
            const keysArr = [...keys];
            if(typeof callback === "function") callback(keysArr);
            return keysArr;
        });
    },

    clearCache : function(pattern) {
        if(pattern==null) pattern = "*";
        //'sample_pattern:*'
        return redis.keys(pattern).then(function (keys) {
            // Use pipeline instead of sending one command each time to improve the performance.
            var pipeline = redis.pipeline();
            keys.forEach(function (key) {
              pipeline.del(key);
            });
            return pipeline.exec();
          });
    },

    //All Cache Store related functions
    getCacheMap: async function(mapkey) {
		if(CACHESTORE_MAP[mapkey]) return CACHESTORE_MAP[mapkey];
		else return {};
	},

    listCacheMapKeys: function() {
        return Object.keys(CACHESTORE_MAP);
    },

	saveCacheMap: async function(mapkey, mapData) {
		CACHESTORE_MAP[mapkey] = mapData;
		
		if(CACHESTORE_SAVE_PERIOD==0) {
			await _CACHE.storeData(CACHESTORE_MAP_KEY, CACHESTORE_MAP);
		}
	},

	deleteCacheMap: async function(mapkey) {
		
		if(CACHESTORE_MAP[mapkey]) delete CACHESTORE_MAP[mapkey];
		
		await _CACHE.storeData(CACHESTORE_MAP_KEY, CACHESTORE_MAP);
	},

	clearCacheMap : async function() {
		CACHESTORE_MAP = {};
		await _CACHE.storeData(CACHESTORE_MAP_KEY, CACHESTORE_MAP);
	}
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}