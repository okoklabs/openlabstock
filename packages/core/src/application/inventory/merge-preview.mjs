import { normalizedMaterialName } from '../../domain/materials/name.mjs';
import { planQuantityMovement } from '../../domain/inventory/quantity.mjs';

// A name suggests a correspondence. Only a common immutable id proves one.
// Keep ambiguity explicit, including a target already owned by another id.
const clean = value => String(value ?? '').normalize('NFKC').trim();
function index(rows, normalize) {
  const ids = new Map(), names = new Map();
  for (const row of rows) {
    ids.set(row.id, row);
    const key = normalize(row.name);
    if (key) names.set(key, names.has(key) ? null : row);
  }
  return { ids, names };
}

function matchRows(kind, ids, local, remote, normalize, describe, problem) {
  const left = index(local, normalize);
  const right = index(remote, normalize);
  const matches = new Map();
  for (const id of ids) {
    const source = left.ids.get(id);
    const label = normalize(source?.name);
    const exact = right.ids.get(id);
    const candidate = exact ?? right.names.get(label);
    const ambiguous = !exact && (candidate === null || left.names.get(label) === null);
    const conflict = !exact && candidate && left.ids.has(candidate.id);
    const reason = !source ? '本机档案已删除' : ambiguous ? '有多条同名档案' : conflict ? '服务器档案已有对应' :
      !candidate ? '未找到对应档案' : problem(source, candidate);
    const target = ambiguous || conflict ? null : candidate;
    matches.set(id, {
      source, target: reason ? null : target,
      display: {
        kind, name: source?.name ?? '已删除', detail: source ? describe(source, false) : '',
        remoteName: target?.name, remoteDetail: target ? describe(target, true) : '',
        reason, ...(!reason && !exact ? { key: kind + ':' + id } : {}),
      },
    });
  }
  return matches;
}

export function prepareMergePreview(local, remote, lines) {
  const groupNames = snapshot => new Map(snapshot.groups.map(group => [group.id, group.name]));
  const groups = groupNames(local), serverGroups = groupNames(remote);
  const members = matchRows('member', new Set(lines.map(line => line.user_id)), local.members, remote.members, clean,
    (row, server) => (server ? serverGroups : groups).get(row.group_id) ?? '分组未知',
    (a, b) => a.id !== b.id && clean(a.name) === '系统所有者' ? '请先在个人资料填写姓名'
      : a.active !== 1 || b.active !== 1 ? '成员已停用'
      : !groups.has(a.group_id) || groups.get(a.group_id) !== serverGroups.get(b.group_id) ? '所属分组不同' : '');
  const materials = matchRows('material', new Set(lines.map(line => line.material_id)),
    local.inventory.materials, remote.inventory.materials, normalizedMaterialName,
    row => [row.spec, row.unit].filter(Boolean).join(' · '),
    (a, b) => a.active !== 1 || b.active !== 1 ? '耗材已归档'
      : a.tracking_mode !== 'quantity' || b.tracking_mode !== 'quantity' ? '请单独核对库存单元'
      : a.unit !== b.unit ? '单位不同' : clean(a.spec) !== clean(b.spec) ? '规格不同' : '');
  const examples = [...members.values(), ...materials.values()].map(entry => entry.display)
    .filter(row => row.reason || row.key);
  const batches = new Map();
  for (const line of lines) {
    const member = members.get(line.user_id);
    const material = materials.get(line.material_id);
    if (!batches.has(line.material_id)) batches.set(line.material_id, {
      name: material.display.name, remoteName: material.display.remoteName,
      before: material.target?.quantity, unit: material.target?.unit,
      needed: new Set(), movements: [], reason: material.display.reason,
    });
    const batch = batches.get(line.material_id);
    for (const row of [member.display, material.display]) if (row.key) batch.needed.add(row.key);
    batch.reason ||= member.display.reason;
    if (!batch.reason && (line.group_id !== member.source.group_id || line.group_name !== groups.get(line.group_id))) {
      batch.reason = '登记时的分组与当前不同';
    }
    if (!line.manual) batch.reason ||= '含盘点、更正或库存事件';
    batch.movements.push({ type: line.type, quantity: line.quantity, unit: line.unit, at: line.occurred_at });
  }
  return { examples, estimate: estimator(batches, new Set(examples.map(row => row.key).filter(Boolean))) };
}

// Retain only the data needed for a temporary, read-only estimate. No account
// permissions, pairing credentials, full history or database references.
function estimator(batches, allowed) {
  for (const batch of batches.values()) batch.movements.sort((a, b) => a.at.localeCompare(b.at));
  return confirmed => {
    if (!Array.isArray(confirmed) || confirmed.length > allowed.size || new Set(confirmed).size !== confirmed.length
      || confirmed.some(key => !allowed.has(key))) {
      throw Object.assign(new Error('档案选择无效，请重新核对。'), { statusCode: 400 });
    }
    const selected = new Set(confirmed);
    const examples = [];
    let included = 0, excluded = 0;
    for (const { name, remoteName, before, unit, needed, movements, reason } of batches.values()) {
      let problem = reason;
      if (!problem && [...needed].some(key => !selected.has(key))) problem = '档案尚未确认';
      let quantity = before;
      if (!problem) for (const move of movements) {
        const result = planQuantityMovement({ quantity, unit }, move.type, move.quantity, move.unit);
        if (!result.ok) {
          problem = result.reason === 'insufficient' ? '服务器库存不足'
            : result.reason === 'unit' ? '流水单位不同' : '请核对流水数量';
          break;
        }
        quantity = result.balance;
      }
      if (problem) excluded += movements.length;
      else included += movements.length;
      examples.push({ name, remoteName, before, unit, count: movements.length,
        ...(problem ? { reason: problem } : { after: quantity }) });
    }
    return { examples, included, excluded };
  };
}
