const { checkExternalTemplateCreation } = require("./external-spreadsheet-create-host.cjs");

exports.run = () => checkExternalTemplateCreation("binary");
