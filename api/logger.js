/*
 * Winston Logger Replacement for Bunyan
 * LEVELS: trace, debug, info, warn, error, fatal
 */

const winston = require("winston");
const DailyRotateFile = require("winston-daily-rotate-file");

const LEVELS = { error: 0, warn: 1, info: 2, log: 2, debug: 3 };
const LOG_MAX = LEVELS[process.env.SERVER_CONSOLE_LOG_LEVEL || (process.env.NODE_ENV === "production" ? "warn" : "info")] ?? 2;
//Console level while bootstrapping (before silenceConsole). Default info; set SERVER_BOOT_CONSOLE_LEVEL=debug to see boot-time debug (e.g. migrations)
const BOOT_MAX = LEVELS[process.env.SERVER_BOOT_CONSOLE_LEVEL || "info"] ?? 2;

//Real console methods, captured before any silencing so boot logs and LOGGER.console keep working
var ORIGINAL_CONSOLE = {};
for (const m of Object.keys(LEVELS)) ORIGINAL_CONSOLE[m] = console[m].bind(console);

//Always-visible channel for important lifecycle lines (startup, init, critical state).
//Ignores SERVER_CONSOLE_LOG_LEVEL; set SERVER_BOOT_LOG=false to mute it too.
global.log_boot = function(...args) {
    if (process.env.SERVER_BOOT_LOG === "false") return;
    ORIGINAL_CONSOLE.log(...args);
};

module.exports = {
  LOGGERS: {},

  preinitialze: function () {
    const that = this;

    const transports = [];

    transports.push(
        new winston.transports.Console({
          level: process.env.CORE_LOGGER_LEVEL || "info",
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

  //Applies SERVER_CONSOLE_LOG_LEVEL to console.*; call once bootstrap is complete so startup output stays visible.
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

  console: function (logLevel, ...args) {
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

global.log_debug = function(...args) {
    if(process.env.TRANSPARENT_LOGGER === "true") console.debug(...args);
    SERVER.getBroker().logger.debug(...args);
}

global.log_info = function(...args) {
    if(process.env.TRANSPARENT_LOGGER === "true") console.info(...args);
    SERVER.getBroker().logger.info(...args);
}

global.log_warn = function(...args) {
    if(process.env.TRANSPARENT_LOGGER === "true") console.warn(...args);
    SERVER.getBroker().logger.warn(...args);
}

global.log_error = function(...args) {
    if(process.env.TRANSPARENT_LOGGER === "true") console.error(...args);
    SERVER.getBroker().logger.error(...args);
}