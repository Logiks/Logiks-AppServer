/*
 * Winston Logger Replacement for Bunyan
 * LEVELS: trace, debug, info, warn, error, fatal
 */

const winston = require("winston");
const DailyRotateFile = require("winston-daily-rotate-file");

const ROOT_DIR = require("path").resolve(__dirname, "..") + "/";
const LEVELS = { error: 0, warn: 1, info: 2, log: 2, debug: 3 };
//Single knob: CORE_LOGGER_LEVEL (error|warn|info|debug, default warn). Core logger and Moleculer file logs follow it.
const LEVEL_ALIASES = { fatal: "error", trace: "debug", log: "info", warning: "warn" };
const LOG_LEVEL = (function () {
  const raw = String(process.env.CORE_LOGGER_LEVEL || "warn").trim().toLowerCase();
  const level = LEVEL_ALIASES[raw] || raw;
  if (LEVELS[level] === undefined || level === "log") {
    console.warn(`CORE_LOGGER_LEVEL '${process.env.CORE_LOGGER_LEVEL}' is not valid (use error|warn|info|debug) - using 'warn'`);
    return "warn";
  }
  return level;
})();
const LOG_MAX = LEVELS[LOG_LEVEL];
//Startup follows CORE_LOGGER_LEVEL exactly (error = only errors). The "... Initialized" lines use log_boot, which always prints.
const BOOT_MAX = LOG_MAX;

//Real console methods, captured before any silencing so boot logs and LOGGER.log_console keep working
var ORIGINAL_CONSOLE = {};
for (const m of Object.keys(LEVELS)) ORIGINAL_CONSOLE[m] = console[m].bind(console);

//Always-visible channel for important lifecycle lines (startup, init, critical state); ignores CORE_LOGGER_LEVEL; set SERVER_BOOT_LOG=false to mute it.
global.log_boot = function(...args) {
    if (process.env.SERVER_BOOT_LOG === "false") return;
    ORIGINAL_CONSOLE.log(...args);
};

//Temporary debug sessions: prints no matter what CORE_LOGGER_LEVEL or SERVER_BOOT_LOG say, tagged with the caller's file:line
//so it is easy to find and remove afterwards. Not for committed code.
global.log_system = function(...args) {
    const frame = (new Error().stack || "").split("\n")[2] || "";
    const where = (frame.match(/\(?([^()\s]+:\d+):\d+\)?\s*$/) || [])[1] || "";
    ORIGINAL_CONSOLE.log("\x1b[35m%s\x1b[0m", `[SYSTEM ${where.replace(ROOT_DIR, "")}]`, ...args);
};

//For repeating problems (reconnect loops, failing commands): logs `kind` at most once per interval via console.error
const _throttleLast = {};
global.log_throttled = function(kind, ...args) {
    const now = Date.now();
    if (_throttleLast[kind] && now - _throttleLast[kind] < 10000) return;
    _throttleLast[kind] = now;
    console.error(...args);
};

module.exports = {
  LEVEL: LOG_LEVEL,

  //A line pushed to the main console by a worker (thread, forked process or another cluster node). kind: "system" | "boot".
  //Like log_system / log_boot it ignores CORE_LOGGER_LEVEL. Colour codes and other control characters are dropped, so a worker cannot move the terminal.
  printFromWorker: function (source, kind, text, where) {
    if (kind === "boot" && process.env.SERVER_BOOT_LOG === "false") return;
    const clean = String(text == null ? "" : text).slice(0, 8000).replace(/\x1b\[[0-9;]*m/g, "").replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
    const tag = `[${kind === "boot" ? "BOOT" : "SYSTEM"} ${source}${where ? " " + String(where).slice(0, 200) : ""}]`;
    ORIGINAL_CONSOLE.log(kind === "boot" ? "\x1b[36m%s\x1b[0m" : "\x1b[35m%s\x1b[0m", tag, clean);
  },

  LOGGERS: {},

  preinitialze: function () {
    const that = this;

    const transports = [];

    transports.push(
        new winston.transports.Console({
          level: LOG_LEVEL,
          format: winston.format.combine(
            winston.format.colorize(),
            winston.format.timestamp(),
            winston.format.printf(({ timestamp, level, message, ...meta }) => {
              return `${timestamp} [${level}] ${message} ${JSON.stringify(meta)}`;
            })
          ),
        })
      );

    that.LOGGERS["core"] = winston.createLogger({
        levels: {
          fatal: 0,
          error: 1,
          warn: 2,
          info: 3,
          debug: 4,
          trace: 5,
        },
        level: "trace",
        format: winston.format.combine(
          winston.format.timestamp(),
          winston.format.json()
        ),
        transports,
      });

    global._LOGGER = this.LOGGERS["core"];

    this.applyConsoleLevel(BOOT_MAX);

    ORIGINAL_CONSOLE['log']("\x1b[36m%s\x1b[0m", "LOGGERS Initialized (Core)");
  },

  //Applies CORE_LOGGER_LEVEL to console.*; call once bootstrap is complete so startup output stays visible.
  silenceConsole: function () {
    this.applyConsoleLevel(LOG_MAX);
  },

  //Restores console.* methods within `max` and no-ops the rest
  applyConsoleLevel: function (max) {
    for (const [m, lvl] of Object.entries(LEVELS)) {
      console[m] = lvl > max ? () => {} : ORIGINAL_CONSOLE[m];
    }
  },

  logKeys: function () {
    return Object.keys(this.LOGGERS);
  },

  get: function (logKey) {
    if (logKey == null || this.LOGGERS[logKey]==undefined) logKey = "core";
    return this.LOGGERS[logKey];
  },

  registerLogger: function (logKey, loggerInstance) {
    this.LOGGERS[logKey] = loggerInstance;
  },

  log_console: function (logLevel, ...args) {
    if (logLevel == null) logLevel = "info";
    else logLevel = logLevel.toLowerCase();
    
    if (LEVELS[logLevel] > LOG_MAX) return;

    if (ORIGINAL_CONSOLE[logLevel]) {
      ORIGINAL_CONSOLE[logLevel](...args);
    } else {
      ORIGINAL_CONSOLE["info"](...args);
    }
  },

  initializeLoggers: function () {
    const that = this;

    _.each(CONFIG.logger, function (logParams, logKey) {
      const transports = [];

      logParams.forEach((cfg) => {
        // Console stream
        if (cfg.stream === "stdout") {
          transports.push(
            new winston.transports.Console({
              level: cfg.level,
              format: winston.format.combine(
                winston.format.colorize(),
                winston.format.timestamp(),
                winston.format.printf(({ timestamp, level, message, ...meta }) => {
                  return `${timestamp} [${level}] ${message} ${JSON.stringify(meta)}`;
                })
              ),
            })
          );
        }

        // Normal file log (info.log)
        if (cfg.path && !cfg.period) {
          transports.push(
            new winston.transports.File({
              filename: cfg.path,
              level: cfg.level,
            })
          );
        }

        // Rotating error log
        if (cfg.path && cfg.period) {
          transports.push(
            new DailyRotateFile({
              filename: cfg.path.replace(".log", "-%DATE%.log"),
              level: cfg.level,
              datePattern: "YYYY-MM-DD",
              zippedArchive: true,
              maxSize: "10m",
              maxFiles: "10d",
            })
          );
        }
      });

      that.LOGGERS[logKey] = winston.createLogger({
        levels: {
          fatal: 0,
          error: 1,
          warn: 2,
          info: 3,
          debug: 4,
          trace: 5,
        },
        level: "trace",
        format: winston.format.combine(
          winston.format.timestamp(),
          winston.format.json()
        ),
        transports,
      });
    });

    ORIGINAL_CONSOLE['log']("\x1b[36m%s\x1b[0m", "LOGGERS Initialized (All)");
  },

  log: function (logObj, logKey, logLevel) {
    if (logKey == null) logKey = "default";
    if (logLevel == null) logLevel = "info";

    const logControl = this.LOGGERS[logKey] || this.LOGGERS["default"];

    if (typeof logObj === "string") {
      logObj = { msg: logObj };
    }

    logObj = _.extend(
      {
        timestamp: global.timeStamp ? global.timeStamp() : moment().format("YYYY-MM-DD HH:mm:ss"),
      },
      logObj
    );

    if (logObj.msg == null && logObj.message != null) {
      logObj.msg = logObj.message;
    }

    const msgString = logObj.msg || "";

    if (logControl) {
      logControl.log({
        level: logLevel,
        message: msgString,
        ...logObj,
      });
    } else {
      console.warn("\x1b[31m%s\x1b[0m", `LOGGER KEY MISSING - ${logKey}`);
    }
  },
};

//Uses the broker logger once it exists; before that (early boot) falls back to the console so nothing is lost or thrown
function brokerLogger(level, ...args) {
    const broker = (typeof SERVER !== "undefined" && SERVER && SERVER.getBroker) ? SERVER.getBroker() : null;
    if (broker && broker.logger) return broker.logger[level](...args);
    if (process.env.TRANSPARENT_LOGGER !== "true") module.exports.log_console(level, ...args);
}

global.log_debug = function(...args) {
    if(process.env.TRANSPARENT_LOGGER === "true") console.debug(...args);
    brokerLogger("debug", ...args);
}

global.log_info = function(...args) {
    if(process.env.TRANSPARENT_LOGGER === "true") console.info(...args);
    brokerLogger("info", ...args);
}

global.log_warn = function(...args) {
    if(process.env.TRANSPARENT_LOGGER === "true") console.warn(...args);
    brokerLogger("warn", ...args);
}

global.log_error = function(...args) {
    if(process.env.TRANSPARENT_LOGGER === "true") console.error(...args);
    brokerLogger("error", ...args);
}