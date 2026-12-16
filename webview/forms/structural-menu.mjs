import { xmlAction } from './xml-context-menu.js';
import { dataAuthoringStrings } from './DataAuthoring.jsx';
import { elementTarget, targetKey } from './editor-model.mjs';
import { formAddPlacement } from './form-drag.mjs';

/** Shared structural actions for the tree and either preview window. */
export function openStructuralMenu(c, index, row, anchor, point) {
  const state = c.state, s = state.strings;
  if (!c.isSelected(row.node)) c.select(row.node);
  const nodes = c.selectedNodes(true);
  const targets = nodes.map(node => elementTarget(node, state.model.root)).filter(target => target?.kind === 'element');
  const target = elementTarget(row.node, state.model.root);
  const place = formAddPlacement(index.nodes, state.model.root, state.formLayout, row);
  const actions = [];
  const structuralEditing = c.writable() && (state.role === 'main' || state.formLayoutEdit);
  if (structuralEditing && place) actions.push({id:'addElement',label:place.inside?s.editAddInside:s.editAdd,icon:'add',run:()=>c.openEditor('addElement',target,undefined,place)});
  const part = structuralEditing && target && state.editSchema?.nodes.find(node => targetKey(node.target) === targetKey(target));
  if (part?.tableParts?.length) actions.push({
    id: 'addTablePart', label: s.editAddTablePart, icon: 'add', run: () => c.openEditor('addTablePart', target),
  });
  if (part?.tablePart) actions.push({
    id: 'remove', label: s.editRemove, icon: 'remove', run: () => c.openEditor('remove', target),
  });
  if (structuralEditing && targets.length) {
    actions.push({id:'move',label:s.editMove,icon:'move',run:()=>c.openEditor('move',target,undefined,{targets})});
    if (targets.length === 1) {
      const parent = index.nodes.get(row.parent)?.node;
      const position = parent?.children.findIndex(child => child.key === row.key) ?? -1;
      const adjacent = position >= 0 && ['InputField', 'CheckBoxField', 'LabelField'].includes(row.node.kind);
      const next = adjacent && parent.children[position + 1];
      const placement = adjacent ? { parent: elementTarget(parent, state.model.root),
        before: next ? elementTarget(next, state.model.root)?.id : null } : undefined;
      actions.push({id:'copy',label:adjacent?s.editDuplicate:s.editCopy,icon:'copy',run:()=>c.openEditor('copy',target,undefined,placement)},
        {id:'remove',label:s.editRemove,icon:'remove',run:()=>c.openEditor('remove',target)});
    }
    if (state.formLayoutEdit) {
      const parent = index.nodes.get(index.nodes.get(nodes[0]?.key)?.parent)?.node;
      const siblings = parent?.children ?? [];
      const start = siblings.findIndex(node => node.key === nodes[0]?.key);
      const groupable = nodes.length > 1 && ['Form', 'UsualGroup', 'Page'].includes(parent?.kind)
        && start >= 0 && nodes.every((node, offset) => siblings[start + offset]?.key === node.key);
      if (groupable) actions.push({id:'group',label:s.editGroupElements,icon:'add',run:()=>c.openEditor('group',target,undefined,{targets})});
      const ungroupable = new Set(state.editSchema?.nodes.filter(node => node.ungroup && node.target.kind === 'element').map(node => node.target.id));
      if (targets.every(target => ungroupable.has(target.id))) actions.push({id:'ungroup',label:s.editUngroup,icon:'remove',run:()=>c.change([{kind:'ungroupElements',targets}])});
    }
  }
  if (state.formClipboard && c.writable() && targets.length) for (const action of ['copy','cut']) actions.push({id:'clipboard'+action,label:action==='copy'?s.editClipboardCopy:s.editClipboardCut,icon:'copy',run:()=>c.post({type:'formClipboard',action,targets})});
  if (state.formClipboard && c.writable() && place) actions.push({id:'clipboardPaste',label:s.editClipboardPaste,icon:'add',run:()=>c.post({type:'formClipboard',action:'paste',parent:place.parent,before:place.before})});
  if (structuralEditing && row.node.kind==='Table') actions.push({id:'tableColumns',label:dataAuthoringStrings(state.locale).dataColumns,icon:'add',run:()=>c.openEditor('tableColumns',target)});
  const parent = index.nodes.get(row.parent);
  if (parent) actions.push({id:'selectParent',label:s.editSelectParent,icon:'up',run:()=>c.select(parent.node,true)});
  if (state.phase === 'ready') actions.push(xmlAction(state, 'locate', s.source, () =>
    c.post({ type: 'locate', target: { kind: 'element', identity: row.node.identity }, revision: state.revision, formSessionId: state.formSessionId })));
  if (!actions.length) return;
  c.menu.open({anchor,...point,label:row.label,actions});
}
