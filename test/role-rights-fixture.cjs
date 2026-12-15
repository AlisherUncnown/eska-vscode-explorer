const fs = require("node:fs/promises");
const path = require("node:path");
const role = "РольПроверки";
exports.role = role;

/** Publish a complete native export before the workbench can auto-open its metadata index. */
exports.prepare = async ({ source }) => {
  const config = path.join(source, "Configuration.xml");
  const ns = "http://v8.1c.ru/8.3/MDClasses";
  const configXml = (await fs.readFile(config, "utf8"))
    .replace("</ChildObjects>", `<Role>${role}</Role></ChildObjects>`);
  const roleDescriptor = path.join(source, "Roles", role + ".xml");
  const rights = path.join(source, "Roles", role, "Ext", "Rights.xml");
  const initial = `<?xml version="1.0" encoding="UTF-8"?>\r\n<Rights xmlns="http://v8.1c.ru/8.2/roles" version="2.20">\r\n  <setForNewObjects>false</setForNewObjects>\r\n  <setForAttributesByDefault>true</setForAttributesByDefault>\r\n  <independentRightsOfChildObjects>false</independentRightsOfChildObjects>\r\n  <object>\r\n    <name>Catalog.Товары</name>\r\n    <right><name>Read</name><value>false</value></right>\r\n  </object>\r\n</Rights>\r\n`;
  await fs.mkdir(path.dirname(rights), { recursive: true });
  await fs.writeFile(config, configXml);
  await fs.writeFile(roleDescriptor, `<MetaDataObject xmlns="${ns}" version="2.20"><Role uuid="6c388996-6f9c-4694-849a-188afcb15853"><Properties><Name>${role}</Name></Properties></Role></MetaDataObject>`);
  await fs.writeFile(rights, initial);
  const cat = path.join(source, "Catalogs", "Товары.xml");
  const catXml = await fs.readFile(cat, "utf8");
  return { rights, initial, config, configXml, cat, catXml };
};
