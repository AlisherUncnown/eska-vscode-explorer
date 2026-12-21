import { objectSchema } from "./metadata-object-protocol.js";
import { nodeKey, type MetadataTree, type TreeEntry, type NodeId } from "./tree.js";

export function isModuleCollection(entry: TreeEntry): boolean {
  const { id } = entry.node;
  return id.kind === "collection" && id.collection.kind === "modules";
}

/** Old backends omit the group until its first source exists. Only their real schema can supply it. */
export class LegacyModuleCollections {
  private readonly branches = new WeakMap<TreeEntry[], Promise<TreeEntry | undefined>>();

  get(tree: MetadataTree, entry: TreeEntry, children: TreeEntry[]): Promise<TreeEntry | undefined> {
    const { id, objectCreation } = entry.node;
    const existing = children.find(isModuleCollection);
    if (id.kind !== "object" || (existing ? existing.node.objectCreation !== undefined : objectCreation !== true)
      || (id.objectId === entry.project.info.root.objectId && !["configuration", "extension"].includes(entry.project.info.type))) {
      return Promise.resolve(undefined);
    }
    const previous = this.branches.get(children);
    if (previous) return previous;
    const pending = this.load(tree, entry, id, children, existing);
    this.branches.set(children, pending);
    return pending;
  }

  private async load(tree: MetadataTree, entry: TreeEntry, id: Extract<NodeId, { kind: "object" }>,
    children: TreeEntry[], existing: TreeEntry | undefined): Promise<TreeEntry | undefined> {
    try {
      const parent = id.objectId === entry.project.info.root.objectId ? null : id.objectId;
      const schema = objectSchema(await tree.request(entry.project, "metadata/objectSchema", { parent }), parent);
      if (entry.children !== children) return;
      const available = schema.operations.includes("create") && Boolean(schema.moduleOptions?.length);
      if (existing) {
        existing.node = { ...existing.node, objectCreation: available };
        return;
      }
      if (!available) return;
      const group = { kind: "collection", owner: id.objectId, collection: { kind: "modules" } } as const;
      // This leaf is presentation-only; the create command still sends the real owner and a fresh plan.
      return { project: entry.project, key: `${entry.project.key}:${nodeKey(group)}`, children: [], previousChildren: [], pending: undefined,
        node: { id: group, parent: id, label: { kind: "key", key: "tree-collection-modules", translations: { "ru-RU": "Модули", "en-US": "Modules" } },
          state: "empty", expandedByDefault: false, rootSection: false, objectCreation: true } };
    } catch {
      this.branches.delete(children);
      return;
    }
  }
}
