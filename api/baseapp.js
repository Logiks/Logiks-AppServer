//For Bootstraping the application

var applicationData = {};
var domainMap = {};

module.exports = {

    initializeApplication: function() {
        //Load all helpers
        fs.readdirSync('./api/helpers/').forEach(function(file) {
            if ((file.indexOf(".js") > 0 && (file.indexOf(".js") + 3 == file.length))) {
                var filePath = path.resolve('./api/helpers/' + file);
                var clsName = file.replace('.js','').toUpperCase();

                _ENV.HELPERS.push(clsName);
                global[clsName] = require(filePath);
                
                if(typeof global[clsName].initialize === "function") {
                    try {
                        global[clsName].initialize();
                    } catch(e) {
                        console.error("Error Initializing Controller "+clsName, e.message);
                    }
                }
            }
        });

        _ENV.HELPERS.push("_CACHE");

        //Load all controllers
        fs.readdirSync('./api/controllers/').forEach(function(file) {
            if ((file.indexOf(".js") > 0 && (file.indexOf(".js") + 3 == file.length))) {
                var filePath = path.resolve('./api/controllers/' + file);
                var clsName = file.replace('.js','').toUpperCase();

                _ENV.CONTROLLERS.push(clsName);
                global[clsName] = require(filePath);

                if(typeof global[clsName].initialize === "function") {
                    try {
                        const isPublic = global[clsName].initialize();
                        if(isPublic===true) {
                            _ENV.CONTROLLERS_PUBLIC.push(clsName);
                        }
                    } catch(e) {
                        console.error("Error Initializing Controller "+clsName, e.message);
                    }
                }
            }
        });

        applicationData = JSON.parse(fs.readFileSync("misc/applications.json", "utf8"));

        log_boot("\x1b[36m%s\x1b[0m",`Bootstrapping Completed with ${applicationData.length} Loaded Applications`);
    },

    //This does migrations and other tasks
    postInitalization: async function() {
        //Migration Testing and Running if required
        console.info("Checking if DB Migration is Required");
        
        switch(process.env.MIGRATION_MODE) {
            case "IMPORT":
                console.info("Running Migration - Importing");
                for (const dbkey of _dbkeys()) {
                    await DBMIGRATOR.startMigration(dbkey);
                }
                break;
            case "EXPORT":
                console.info("Running Migration - Exporting");
                for (const dbkey of _dbkeys()) {
                    await DBMIGRATOR.saveMigrationScript(dbkey);
                }
                break;
            default:
                console.info("Running Migration - Mode Not Supported", "grey");
        }

        AUTOJOBS.startJobs();

        AICORE.startQueueConsumer();

        WEBHOOKS.startQueueConsumer();

        _DB.db_startWriteBuffer();

        DATAMODELS.initializeCompleted();

        log_boot("\x1b[36m%s\x1b[0m",`Post Initalization Completed`);
    },

    //All applications of applications.json (a copy, so the caller cannot change it)
    listApplications: function() {
        return _.cloneDeep(Array.isArray(applicationData) ? applicationData : []);
    },

    //Adds an application to applications.json, or replaces the one with the same appid
    saveApplication: function(entry) {
        const list = this.listApplications().filter(a => a.appid !== entry.appid);
        list.push(entry);
        writeApplications(list);
    },

    //Removes an application from applications.json, returns false when it is not there
    removeApplication: function(appID) {
        const list = this.listApplications();
        const rest = list.filter(a => a.appid !== appID);
        if(rest.length === list.length) return false;
        writeApplications(rest);
        return true;
    },

    getAppInfo: async function(appID) {
        //var selectedApplication = applicationData.filter(a=>a.domain.indexOf(serverHost)>=0);
        var selectedApplication = applicationData.filter(a=>a.appid==appID);

        if(selectedApplication.length<=0) {
            return false;
        }
        
        return _.cloneDeep(selectedApplication[0]);
    },

    //Forgets the domains this gateway remembered, so the next request reads the table again
    clearDomains: function() {
        domainMap = {};
    },

    getAppForDomain: async function(serverHost) {
        if(domainMap[serverHost]) return domainMap[serverHost];

        var domainInfo = await _DB.db_selectQ("appdb", "lgks_domains", "*", {
                domain_host: serverHost,
                blocked: "false"
            },{});
        if(!domainInfo || !domainInfo.results || domainInfo.results.length<=0) return false;
        
        domainMap[serverHost] = domainInfo.results[0];

        return domainMap[serverHost];
    }
}


//Writes applications.json and uses it at once. The old file is kept in temp/files/applications/ (newest 20)
function writeApplications(list) {
    const file = "misc/applications.json";
    const backups = "temp/files/applications";

    fs.mkdirSync(backups, { recursive: true });
    if(fs.existsSync(file)) {
        fs.copyFileSync(file, path.join(backups, `applications.json.${Date.now()}`));
        fs.readdirSync(backups).sort().slice(0, -20).forEach(f => fs.rmSync(path.join(backups, f)));
    }

    //write next to the file and rename, so a crash never leaves half a file
    fs.writeFileSync(file + ".tmp", JSON.stringify(list, null, 4));
    fs.renameSync(file + ".tmp", file);

    applicationData = list;
    domainMap = {};
}
