/*
 * Main Server, this is the starting point of full system
 * 
 * @author : Bismay <bismay@smartinfologiks.com>
 * */
const packageConfig = require('./package.json');

require("dotenv").config({
  quiet: true
});

// -------------------------
// ENV & CONFIG
// -------------------------
const REQUIRED_ENV = ["SERVER_ID", "TRANSPORTER", "NODE_ENV"];
REQUIRED_ENV.forEach((key) => {
	if (!process.env[key]) {
		console.error(`❌ Missing required env variable: ${key}`);
		process.exit(1);
	}
});

global._ENV = {SERVICES:[], HELPERS: [], CONTROLLERS: [], CONTROLLERS_PUBLIC: []};
global.CONFIG = {};

global._ = require("lodash");
global.fs = require("fs");
global.path = require("path");
global.axios = require("axios");
global.moment = require("moment");
global.crypto = require('crypto');

global.ROOT_PATH = __dirname;
global.START_TIME = moment().format();

global.isProd = process.env.NODE_ENV === "production";
global.isStaging = process.env.NODE_ENV === "uat" || process.env.NODE_ENV === "staging";
// The only mode where dev tools are on and weak secrets are tolerated. Any other value (including typos) is treated as a real deployment.
global.isDevelopment = process.env.NODE_ENV === "development";

console.log("\x1b[34m%s\x1b[0m","\nAppServer Initialization Started", process.env.NODE_ENV);
console.log("");

//Load Core Modules
require('./api/commons');

const LOGGER = require('./api/logger');
global.LOGGER = LOGGER;

const CACHE = require('./api/cache');
global._CACHE = CACHE;

LOGGER.preinitialze();

// -------------------------
// Application Initialization
// -------------------------

global.BASEAPP = require('./api/baseapp');
const SERVER = require('./api/server');
global.SERVER = SERVER;

async function main() {
    var tempConfig = {};
    switch(process.env.CONFIG_TYPE) {
        case "LOCAL":
            tempConfig = require(process.env.CONFIG_FILE);
            break;
        case "REMOTE":
            try {
                let tempData = await axios.get(process.env.CONFIG_FILE);
                tempConfig = tempData.data;
            } catch(e) {
                console.error("\n\nConfig File Not Found, Shuting Down Server @ "+moment().format(), e.message);
                process.exit(0);
            }
            break;
        default:
            console.info("\n\nConfig Type Not Supported, Skipping the loading of Config");
    }
    const systemConfig = require("./system.json");
    global.CONFIG = _.extend({}, tempConfig, systemConfig, packageConfig, {
        "SERVER_ID": process.env.SERVER_ID,
        "ROOT_PATH": __dirname,
        "VERSION": packageConfig.version,
        "BUILD": packageConfig.version.replaceAll(/\./g, "")
    });

    // Refuse to start a real deployment with missing, short or sample secrets (development only gets warnings)
    const startupCheck = require("./api/startupChecks").check(global.CONFIG, process.env, global.isDevelopment);
    startupCheck.warnings.forEach(w => console.warn("\x1b[33m%s\x1b[0m", "⚠ " + w));
    if(startupCheck.errors.length > 0) {
        startupCheck.errors.forEach(e => console.error("\x1b[31m%s\x1b[0m", "❌ " + e));
        console.error("\nStartup refused: fix the secrets above, or run with NODE_ENV=development on a developer machine.");
        process.exit(1);
    }

    await _CACHE.initialize();

    LOGGER.initializeLoggers();

    BASEAPP.initializeApplication();

    SERVER.start();

    setTimeout(async function() {
        await BASEAPP.postInitalization();

        log_boot("\n\x1b[32m%s\x1b[0m\n", `AppServer Started @ `+moment().format()+` and can be accessed on ${process.env.HOST}:${process.env.PORT}/`);
        
        //Bootstrap finished: from here on console.* obeys SERVER_CONSOLE_LOG_LEVEL
        LOGGER.silenceConsole();
    }, 2000);
}

//starting the main service
main();
