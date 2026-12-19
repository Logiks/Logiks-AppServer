//Misc Helper Functions

const { JSONPath } = require('jsonpath-plus');

const sha1 = require('sha1');
const { v4: uuidv4 } = require('uuid');

// Redaction defaults (used by MISC.redact / MISC.redactUrl). Key names that hold credentials, and query-string params that carry tokens.
const REDACT_KEYS = /authorization|cookie|password|passwd|secret|token|api[-_]?key|credential|private|signature|otp|pin$/i;
const REDACT_URL_PARAMS = ["api_key", "tkn", "s2stkn", "token", "access_token", "ticket", "auth", "retoken"];
const REDACT_MASK = "[redacted]";

//A RegExp is used as is; an array of names matches case-insensitively and exactly
function nameMatcher(spec) {
  if (spec instanceof RegExp) return (name) => { spec.lastIndex = 0; return spec.test(name); };
  const names = new Set((Array.isArray(spec) ? spec : [spec]).map(n => String(n).toLowerCase()));
  return (name) => names.has(String(name).toLowerCase());
}

module.exports = {

  initialize: function() {
    log_boot("\x1b[36m%s\x1b[0m","Misc Attributes and Supporting Methods Initialized");
  },

  getEnv: function() {
    return process.env.NODE_ENV?process.env.NODE_ENV.toUpperCase():"DEV";
  },

  slugify : function(text) {
    return text.toString().toLowerCase()
      .replace(/\s+/g, '-')           // Replace spaces with -
      .replace(/[^\w\-]+/g, '')       // Remove all non-word chars
      .replace(/\-\-+/g, '-')         // Replace multiple - with single -
      .replace(/^-+/, '')             // Trim - from start of text
      .replace(/-+$/, '');            // Trim - from end of text
  },

  toTitle : function(str) {
    return str.toLowerCase().replace(/\b[a-z]/g, function(letter) {
        return letter.toUpperCase();
      });
  },

  urlify : function(jsonObject) {
    let urlParameters = Object.entries(jsonObject).map(e => e.join('=')).join('&');
    return urlParameters;
  },
    
  getDebugInfo : function(ctx, req, res) {
    return {
        "RUNNING_SINCE":moment().subtract(process.uptime(), "seconds").fromNow(),
        "DEBUG": CONFIG.debug,
        "AUDIT": CONFIG.audit,
        "PATH": req?.url,
        "BODY": req.body,
        "QUERY": req.query,
        "PARAMS": req.params,
        "HEADERS": req.headers,
        "GUID":req.get("GUID"),
        // "DEVID":req.body.devid,

        // "CONNECT": CONNECTPARAMS
      };
  },

  executeFunctionByName: async function(functionName, dataParams, ctx) {
    const func = global[functionName];
    const functionArr = functionName.split(".");

    if (typeof func === "function") {
      return func(dataParams, ctx);
    } else if(global[functionArr[0]] && typeof global[functionArr[0]][functionArr[1]] === "function") {
      return global[functionArr[0]][functionArr[1]](dataParams, ctx);
    } else {
      return ctx.call(functionName, dataParams);
    }
  },

  generateUUID : function(prefix,n) {
    //Math.ceil(Math.random()*10000000)+"-"+uuidv4();
    //return Math.random(1000000);
    if(n==null) n = 8;
    var add = 1, max = 12 - add;

    if (n > max) {
      return module.exports.generateUUID(prefix, max) + module.exports.generateUUID("", n - max);
    }

    max = Math.pow(10, n + add);
    var min = max / 10; // Math.pow(10, n) basically 
    var number = Math.floor(Math.random() * (max - min + 1)) + min;

    return prefix+sha1(("" + number).substring(add)+uuidv4()+moment().format("Y-M-DTHH:mm:ss"));
  },

  timeStamp : function() {
    return moment().format("YYYY-MM-DD HH:mm:ss");
  },

  isHTTPS: function(ctx) {
    const isHttps =
        ctx.meta.headers?.["x-forwarded-proto"] === "https" ||
        ctx.meta.headers?.["x-forwarded-ssl"] === "on" ||
        ctx.meta.headers?.["forwarded"]?.includes("proto=https") ||
        ctx.meta.protocol === "https";

    return isHttps;
  },

  // X-Forwarded-For is client-controlled unless a trusted proxy appended to it, so it is only honoured when the
  // direct peer is a proxy: CONFIG.trust_proxy = true/false to force, otherwise loopback/private peers are trusted.
  // CONFIG.trust_proxy_hops (default 1) is how many trusted proxies sit in front; the entry they added is read
  // from the right, never the left (which the client can set freely).
  getClientIP : function(req) {
    const peer = (req.connection?.remoteAddress || req.socket?.remoteAddress || "0.0.0.0").replace(/^::ffff:/, "");
    const xfwd = req.headers["x-forwarded-for"];

    if (xfwd) {
      const trust = CONFIG?.trust_proxy;
      const peerIsProxy = trust === true || (trust !== false && /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|::1$|f[cd][0-9a-f]{2}:)/i.test(peer));
      if (peerIsProxy) {
        const chain = String(xfwd).split(",").map(a => a.trim()).filter(a => a.length > 0);
        const hops = parseInt(CONFIG?.trust_proxy_hops) || 1;
        if (chain.length > 0) return chain[Math.max(chain.length - hops, 0)].replace(/^::ffff:/, "");
      }
    }
    return peer;
  },

  // coarse IP block for hijack detection (e.g., 192.168.1.*)
  getIpBlock : function(ip) {
    if (!ip) return "unknown";
    const parts = ip.split(":").pop().split("."); // handle IPv6-mapped IPv4
    if (parts.length < 2) return ip;
    return parts.slice(0, 2).join("."); // /16 style
  },


  getAdditionalParams : function(dataObj) {
      if(dataObj.userId!=null) {
        dataObj.created_by = dataObj.userId;
      }
      if(dataObj.geocordinates!=null) {
        dataObj.geolocation = dataObj.geocordinates;
      }
      return _.pickBy(dataObj, function(value, key) {
                      return (["geolocation","clientip","medium","site","host","created_by"].indexOf(key)>=0);
                    }, {});
  },

  generateDefaultDBRecord : function(ctx, forUpdate = false) {
    var dated = moment().format("Y-MM-DD HH:mm:ss");
    // console.log("generateDefaultDBRecord", ctx.meta.user);
    if(forUpdate) {
      return {
        "edited_on": dated,
        "edited_by": ctx.meta?.user?.userId || ctx.userId || "-",
      };
    } else {
      return {
        "guid": ctx?.meta?.user?.guid || ctx.guid || "-",
        "created_on": dated,
        "created_by": ctx?.meta?.user?.userId || ctx.userId || "-",
        "edited_on": dated,
        "edited_by": ctx?.meta?.user?.userId || ctx.userId || "-",
      };
    }
  },

  processUpdateQueryFromBody : function(ctx, tableName, whereCond, extraFields = "edited_on=?") {
    var dated = moment().format("YYYY-MM-DD HH:mm:ss");
    
    var strUpdate = [];
    _.each(ctx.params.fields, function(a,b) {
      strUpdate.push(b+'=?');
    });
    var strSQL = "UPDATE "+tableName+" SET "+strUpdate.join(", ")+","+extraFields+" WHERE "+whereCond;
    
    var dataValues = Object.values(ctx.params.fields);
    
    if(extraFields == "edited_on=?") {
      dataValues.push(dated);
    }
    
    return {
      "sql" : strSQL,
      "data" : dataValues
    };
  },

  geoDistanceMeters: function(g1, g2) {
    const [lat1, lon1] = g1.split(",").map(Number);
    const [lat2, lon2] = g2.split(",").map(Number);

    const R = 6371000;
    const toRad = d => d * Math.PI / 180;

    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);

    const a =
      Math.sin(dLat / 2) ** 2 +
      Math.cos(toRad(lat1)) *
      Math.cos(toRad(lat2)) *
      Math.sin(dLon / 2) ** 2;

    const c = 2 * Math.asin(Math.sqrt(a));
    return R * c;
  },

  // Returns a copy of `value` with the values of secret-looking keys replaced by a mask; the input is never changed.
  // Works on any JSON-like data (objects, arrays, nested), for logs, events, audit rows, API responses etc.
  //   options.keys      RegExp | string[]  keys to mask; replaces the defaults (password, token, secret, authorization, cookie, api key...)
  //   options.extraKeys RegExp | string[]  keys to mask in addition to `keys`
  //   options.mask      replacement text (default "[redacted]")
  //   options.maxDepth  nesting kept (default 5, deeper becomes "[depth limit]")
  //   options.maxItems  array items kept (default 20; Infinity keeps all)
  redact: function(value, options = {}) {
    const opts = options || {};
    const isSecret = nameMatcher(opts.keys || REDACT_KEYS);
    const isExtra = opts.extraKeys ? nameMatcher(opts.extraKeys) : () => false;
    const mask = opts.mask !== undefined ? opts.mask : REDACT_MASK;
    const maxDepth = opts.maxDepth !== undefined ? opts.maxDepth : 5;
    const maxItems = opts.maxItems !== undefined ? opts.maxItems : 20;
    const seen = new WeakSet();

    const walk = (v, depth) => {
      if (v == null || typeof v !== "object") return v;
      if (v instanceof Date) return v;
      if (typeof Buffer !== "undefined" && Buffer.isBuffer(v)) return `[buffer ${v.length} bytes]`;
      if (v instanceof Error) return { name: v.name, message: v.message };
      if (seen.has(v)) return "[circular]";
      if (depth > maxDepth) return "[depth limit]";
      seen.add(v);
      let out;
      if (Array.isArray(v)) {
        out = v.slice(0, maxItems).map(item => walk(item, depth + 1));
        if (v.length > maxItems) out.push(`...(+${v.length - maxItems} more)`);
      } else {
        out = {};
        for (const [k, item] of Object.entries(v)) {
          out[k] = (isSecret(k) || isExtra(k)) ? mask : walk(item, depth + 1);
        }
      }
      seen.delete(v);
      return out;
    };
    return walk(value, 0);
  },

  // Blanks the value of token-carrying query-string params in a URL or query string (default: api_key, tkn, token, access_token, auth...).
  //   options.params  RegExp | string[]  params to blank, replaces the defaults;  options.mask  replacement text
  redactUrl: function(url, options = {}) {
    const opts = options || {};
    const isSecret = nameMatcher(opts.params || REDACT_URL_PARAMS);
    const mask = opts.mask !== undefined ? opts.mask : REDACT_MASK;
    return String(url || "").replace(/([?&])([^=&#]+)=([^&#]*)/g, (all, sep, name, val) => isSecret(name) ? `${sep}${name}=${mask}` : all);
  },

  _replaceObj: async function(jsonObj, ctx, strict = false) {
    if(!jsonObj) return {};
    try {
        var tempJSON = JSON.stringify(jsonObj);
        tempJSON = await _replaceCtx(tempJSON, ctx, strict)
        tempJSON = JSON.parse(tempJSON);

        return tempJSON;
    } catch(e) {
        return jsonObj;
    }
  },

  _replace: function(text, data, strict = true) {
    return _replace(text, data, strict);
  },

  _replaceCtx: async function(text, ctx, strict = true) {
    return _replaceCtx(text, ctx, strict);
  }
}


global._ling = async function(text, appId, toLang = false) {
  if(!toLang) toLang = CONFIG.default_lang;
  return LINGUALIZER.translate(text, appId, toLang);
}

global._replaceCtx = async function(text, ctx, strict = true) {
  if (text === null || text === undefined) return text;
  if (typeof text !== "string") return text;

  var newMeta = await ENV.fetchEnvInfo(ctx?.meta || {});
  // Request params first, so they can never replace a trusted session / system value
  // SESS_* and TMP_* values come only from the server, never from the request
  const params = ENV.stripTrustedKeys(SESSVAR.stripKeys(ctx?.params));
  const meta = ENV.stripTrustedKeys(SESSVAR.stripKeys(ctx?.meta));

  return _replace(text, _.extend({}, params, meta, newMeta), strict);
}

// format, when given, is applied to every substituted value (e.g. HTML escaping)
global._replace = function(text, data, strict = true, format = (v) => v) {
  if (text === null || text === undefined) return text;
  if (typeof text !== "string") return text;
  
  if(data==null) data = {};

  // One pass over the text, so a substituted value is never scanned again for more variables.
  // Syntaxes: ${key}, {{key}}, #key#, %key%  (a key starting with "$" is a JSON path)
  return text.replace(/\$\{([^}]+)\}|\{\{([^}]+)\}\}|#([^#]+)#|%([^%]+)%/g, (match, k1, k2, k3, k4) => {
      const key = k1 ?? k2 ?? k3 ?? k4;
      const isPercent = k4 !== undefined;

      if(key.substr(0,1)=="$") {//for json path
          var result = JSONPath({path: key.substr(2), json: data});
          if(Array.isArray(result)) result = result.join(",");
          return format(result);
      }
      if(!data.data) data.data = {};
      const isBlank = (v) => v === undefined || v === null || v === "";
      const value = isBlank(data[key]) ? data?.data[key] : data[key];

      // %...% is also the SQL LIKE wildcard, so an unknown key is left exactly as written
      if(isPercent && isBlank(value)) return match;

      if(isBlank(value)) return strict ? "" : match;
      return format(value);
  });
}

// SQL variant of _replace, used by QUERY. Differences:
//  - %key% is never substituted, because % is the SQL LIKE wildcard
//  - values are not formatted here: the caller passes data already made SQL-safe (QUERY wraps it in sqlSafeData,
//    which escapes strings at any depth, so values found through a JSON path are escaped as well)
// One pass over the text, so a substituted value is never scanned again for more variables.
// Syntaxes: ${key}, {{key}}, #key#  (a key starting with "$" is a JSON path)
global._replaceForQuery = function(text, data, strict = true) {
  if (text === null || text === undefined) return text;
  if (typeof text !== "string") return text;

  if(data==null) data = {};

  const isBlank = (v) => v === undefined || v === null || v === "";

  return text.replace(/\$\{([^}]+)\}|\{\{([^}]+)\}\}|#([^#]+)#/g, (match, k1, k2, k3) => {
      const key = k1 ?? k2 ?? k3;

      let value;
      if(key.substr(0,1)=="$") {//for json path
          value = JSONPath({path: key.substr(2), json: data});
          if(Array.isArray(value)) value = value.join(",");
      } else {
          value = isBlank(data[key]) ? data.data?.[key] : data[key];
      }

      // 0 and false are real values; only missing/empty ones fall back to the unknown-key rule
      if(isBlank(value)) return strict ? "" : match;
      return value;
  });
}

global.convertToValidatorRules = function(schema, mode="edit") {
  const rules = {};

  for (const field in schema) {
    const config = schema[field];
    const ruleParts = [];

    // A field with no vmode is validated in every mode; one with a vmode only in that mode
    if(config.vmode && config.vmode!=mode) {//mode=="create" && config.vmode="edit"
      continue;
    }
    if(config.vmode=="view") {
      continue;
    }

    // Required rule
    if (config.required === true) {
      ruleParts.push("required");
    } else {
      //ruleParts.push("nullable");
    }

    // Type-based rules
    // if (config.type === "dataSelector") {
    //   if (config.groupid === "boolean") {
    //     ruleParts.push("boolean");
    //   } 
    //   else if (config.groupid === "country") {
    //     // Typically country could be a string or numeric ID
    //     ruleParts.push("string");
    //     ruleParts.push("min:2");
    //   } 
    //   else {
    //     ruleParts.push("string");
    //   }
    // } 
    // else {
    //   ruleParts.push("string");
    // }

    // Custom validations
    if (config.validation) {
      switch (config.validation) {
        case "mobile":
          // Change this as per your country rules
          ruleParts.push("regex:/^[6-9]\\d{9}$/");
          break;

        case "email":
          ruleParts.push("email");
          break;

        case "numeric":
          ruleParts.push("numeric");
          break;

        default:
          ruleParts.push(config.validation);
      }
    }

    if(ruleParts.length>0) rules[field] = ruleParts.join("|");
  }

  return rules;
}

global.is_numeric  = function(value) {
  return typeof value === 'number' ||
    (typeof value === 'string' &&
     value.trim() !== '' &&
     !isNaN(value));
}

global.is_float = function(value) {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    !Number.isInteger(value)
  );
}