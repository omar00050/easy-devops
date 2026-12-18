/**
 * e2e/lib/xsd-validate.mjs
 *
 * A small, dependency-free XML parser and XML Schema (XSD) validator, covering
 * the constructs used by the vendored Windows Task Scheduler schema fixture
 * (`e2e/fixtures/task-scheduler-schema.xsd`):
 *
 *   - elements (`name`, `type`, `minOccurs`, `maxOccurs`, `ref`, `fixed`)
 *   - attributes (`type`, `use="required"|"optional"`, `fixed`)
 *   - `xs:complexType` with `xs:all`, `xs:sequence`, `xs:choice`
 *   - `xs:group` + `xs:group ref`
 *   - `xs:complexContent` / `xs:extension base="..."`
 *   - `xs:simpleContent` / `xs:extension` with attributes
 *   - `xs:simpleType` / `xs:restriction` with `enumeration`, `pattern`,
 *     `minLength`, `maxLength`, `minInclusive`, `maxInclusive`
 *   - `xs:any` (accepts one child element)
 *   - `elementFormDefault="qualified"` and the schema target namespace
 *
 * Exports:
 *   validateXmlAgainstXsd(xml, xsdText) -> { ok: boolean, errors: string[] }
 *
 * Nothing here touches the filesystem or network; the caller supplies both the
 * XML text and the XSD text.
 */

const XSD_NS = 'http://www.w3.org/2001/XMLSchema';
const XML_NS = 'http://www.w3.org/XML/1998/namespace';

// ─── XML parsing ─────────────────────────────────────────────────────────────

function isValidCodePoint(cp) {
  return cp === 0x9 || cp === 0xA || cp === 0xD
    || (cp >= 0x20 && cp <= 0xD7FF)
    || (cp >= 0xE000 && cp <= 0xFFFD)
    || (cp >= 0x10000 && cp <= 0x10FFFF);
}

function splitQName(name) {
  const parts = name.split(':');
  if (parts.length === 1) return [null, name];
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new Error(`invalid qualified name '${name}'`);
  }
  return [parts[0], parts[1]];
}

function decodeEntities(raw, where) {
  let out = '';
  let at = 0;
  while (at < raw.length) {
    const amp = raw.indexOf('&', at);
    if (amp === -1) {
      out += raw.slice(at);
      break;
    }
    out += raw.slice(at, amp);
    const semi = raw.indexOf(';', amp + 1);
    if (semi === -1) throw new Error(`unescaped '&' in ${where}`);
    const entity = raw.slice(amp + 1, semi);
    if (entity === 'amp') out += '&';
    else if (entity === 'lt') out += '<';
    else if (entity === 'gt') out += '>';
    else if (entity === 'quot') out += '"';
    else if (entity === 'apos') out += "'";
    else if (/^#x[0-9a-fA-F]+$/.test(entity)) {
      const cp = parseInt(entity.slice(2), 16);
      if (!isValidCodePoint(cp)) throw new Error(`invalid character reference &${entity}; in ${where}`);
      out += String.fromCodePoint(cp);
    } else if (/^#\d+$/.test(entity)) {
      const cp = parseInt(entity.slice(1), 10);
      if (!isValidCodePoint(cp)) throw new Error(`invalid character reference &${entity}; in ${where}`);
      out += String.fromCodePoint(cp);
    } else {
      throw new Error(`unknown entity &${entity}; in ${where}`);
    }
    at = semi + 1;
  }
  return out;
}

function parseXml(source) {
  const text = String(source ?? '').replace(/^\uFEFF/, '');
  let at = 0;

  const fail = (message) => {
    throw new Error(`${message} (at offset ${at})`);
  };

  const skipWhitespace = () => {
    while (at < text.length && /\s/.test(text[at])) at += 1;
  };

  const readName = () => {
    const match = /^[A-Za-z_][A-Za-z0-9_.:-]*/.exec(text.slice(at));
    if (!match) fail('expected an XML name');
    at += match[0].length;
    return match[0];
  };

  const skipComment = () => {
    const end = text.indexOf('-->', at + 4);
    if (end === -1) fail('unterminated comment');
    at = end + 3;
  };

  const skipPI = () => {
    const end = text.indexOf('?>', at + 2);
    if (end === -1) fail('unterminated processing instruction');
    at = end + 2;
  };

  const parseElement = (parentNs) => {
    const startOffset = at;
    if (text[at] !== '<') fail('expected an element');
    at += 1;
    if (text[at] === '/' || text[at] === '!' || text[at] === '?') {
      fail('expected an element name');
    }
    const rawName = readName();

    const rawAttrs = [];
    const seenRawAttrs = new Set();
    let selfClosing = false;
    for (;;) {
      const wsStart = at;
      skipWhitespace();
      if (at >= text.length) fail(`unterminated start tag <${rawName}>`);
      if (text.startsWith('/>', at)) {
        at += 2;
        selfClosing = true;
        break;
      }
      if (text[at] === '>') {
        at += 1;
        break;
      }
      if (at === wsStart) fail(`expected whitespace before an attribute on <${rawName}>`);
      const attrName = readName();
      skipWhitespace();
      if (text[at] !== '=') fail(`expected '=' after attribute ${attrName}`);
      at += 1;
      skipWhitespace();
      const quote = text[at];
      if (quote !== '"' && quote !== "'") fail(`expected a quoted value for attribute ${attrName}`);
      at += 1;
      const end = text.indexOf(quote, at);
      if (end === -1) fail(`unterminated value for attribute ${attrName}`);
      const rawValue = text.slice(at, end);
      if (rawValue.includes('<')) fail(`'<' is not allowed in attribute ${attrName}`);
      at = end + 1;
      if (seenRawAttrs.has(attrName)) fail(`duplicate attribute ${attrName}`);
      seenRawAttrs.add(attrName);
      rawAttrs.push({ name: attrName, value: decodeEntities(rawValue, `attribute ${attrName}`) });
    }

    const nsMap = { ...parentNs };
    for (const attr of rawAttrs) {
      if (attr.name === 'xmlns') nsMap[''] = attr.value;
      else if (attr.name.startsWith('xmlns:')) {
        const prefix = attr.name.slice('xmlns:'.length);
        if (!prefix) fail('an empty namespace prefix declaration');
        nsMap[prefix] = attr.value;
      }
    }

    let prefix;
    let localName;
    try {
      [prefix, localName] = splitQName(rawName);
    } catch (error) {
      fail(error.message);
    }
    let ns;
    if (prefix) {
      ns = prefix === 'xml' ? XML_NS : nsMap[prefix];
      if (ns === undefined) fail(`unbound namespace prefix '${prefix}' on <${rawName}>`);
    } else {
      ns = nsMap[''] ?? '';
    }

    const attrs = [];
    const seenExpanded = new Set();
    for (const attr of rawAttrs) {
      if (attr.name === 'xmlns' || attr.name.startsWith('xmlns:')) continue;
      let attrPrefix;
      let attrLocal;
      try {
        [attrPrefix, attrLocal] = splitQName(attr.name);
      } catch (error) {
        fail(error.message);
      }
      let attrNs;
      if (attrPrefix) {
        attrNs = attrPrefix === 'xml' ? XML_NS : nsMap[attrPrefix];
        if (attrNs === undefined) fail(`unbound namespace prefix '${attrPrefix}' on attribute ${attr.name}`);
      } else {
        attrNs = '';
      }
      const key = `${attrNs}\u0000${attrLocal}`;
      if (seenExpanded.has(key)) fail(`duplicate attribute ${attr.name}`);
      seenExpanded.add(key);
      attrs.push({ name: attrLocal, prefix: attrPrefix, ns: attrNs, value: attr.value });
    }

    const node = {
      name: localName,
      prefix,
      ns,
      attrs,
      nsMap,
      children: [],
      text: '',
    };
    if (selfClosing) return node;

    while (at < text.length) {
      if (text.startsWith('</', at)) {
        at += 2;
        const closeName = readName();
        skipWhitespace();
        if (text[at] !== '>') fail(`expected '>' in closing tag </${closeName}>`);
        at += 1;
        if (closeName !== rawName) {
          fail(`mismatched closing tag </${closeName}> for <${rawName}> opened at offset ${startOffset}`);
        }
        return node;
      }
      if (text.startsWith('<!--', at)) {
        skipComment();
        continue;
      }
      if (text.startsWith('<![CDATA[', at)) {
        const end = text.indexOf(']]>', at + 9);
        if (end === -1) fail('unterminated CDATA section');
        node.text += text.slice(at + 9, end);
        at = end + 3;
        continue;
      }
      if (text.startsWith('<?', at)) {
        skipPI();
        continue;
      }
      if (text[at] === '<') {
        if (text.startsWith('<!', at)) fail('unsupported markup declaration');
        node.children.push(parseElement(nsMap));
        continue;
      }
      const nextLt = text.indexOf('<', at);
      const end = nextLt === -1 ? text.length : nextLt;
      const rawText = text.slice(at, end);
      node.text += decodeEntities(rawText, `text inside <${rawName}>`);
      at = end;
    }
    fail(`unclosed element <${rawName}> opened at offset ${startOffset}`);
  };

  let root = null;
  while (at < text.length) {
    if (/\s/.test(text[at])) {
      at += 1;
      continue;
    }
    if (text.startsWith('<!--', at)) {
      skipComment();
      continue;
    }
    if (text.startsWith('<?', at)) {
      skipPI();
      continue;
    }
    if (text.startsWith('<!DOCTYPE', at) || text.startsWith('<!doctype', at)) {
      fail('DOCTYPE declarations are not supported');
    }
    if (text[at] === '<') {
      if (root) fail('more than one root element');
      root = parseElement({});
      continue;
    }
    fail('unexpected text outside the root element');
  }
  if (!root) fail('no root element');
  return root;
}

// ─── Schema loading ──────────────────────────────────────────────────────────

function attrOf(node, name) {
  const found = node.attrs.find((a) => a.ns === '' && a.name === name);
  return found ? found.value : null;
}

function isXs(node, name) {
  return node.ns === XSD_NS && node.name === name;
}

function resolveQName(raw, node) {
  const value = String(raw ?? '').trim();
  if (!value) throw new Error('empty QName');
  const idx = value.indexOf(':');
  if (idx === -1) return { ns: node.nsMap[''] ?? '', local: value };
  const prefix = value.slice(0, idx);
  const local = value.slice(idx + 1);
  if (!prefix || !local) throw new Error(`invalid QName '${value}'`);
  const ns = node.nsMap[prefix];
  if (ns === undefined) throw new Error(`unbound prefix '${prefix}' in QName '${value}'`);
  return { ns, local };
}

function parseOccurs(raw, fallback) {
  if (raw === null || raw === undefined) return fallback;
  if (raw === 'unbounded') return Infinity;
  const number = Number(raw);
  if (!Number.isInteger(number) || number < 0) throw new Error(`invalid occurs value '${raw}'`);
  return number;
}

function parseFacets(restrictionNode) {
  const facets = {
    enumeration: [],
    pattern: [],
    minLength: null,
    maxLength: null,
    length: null,
    minInclusive: null,
    maxInclusive: null,
    minExclusive: null,
    maxExclusive: null,
  };
  for (const child of restrictionNode.children) {
    if (child.ns !== XSD_NS) continue;
    const value = attrOf(child, 'value');
    if (value === null) continue;
    switch (child.name) {
      case 'enumeration': facets.enumeration.push(value); break;
      case 'pattern': facets.pattern.push(value); break;
      case 'minLength': facets.minLength = Number(value); break;
      case 'maxLength': facets.maxLength = Number(value); break;
      case 'length': facets.length = Number(value); break;
      case 'minInclusive': facets.minInclusive = value; break;
      case 'maxInclusive': facets.maxInclusive = value; break;
      case 'minExclusive': facets.minExclusive = value; break;
      case 'maxExclusive': facets.maxExclusive = value; break;
      default: break;
    }
  }
  return facets;
}

function parseSimpleTypeNode(node) {
  const name = attrOf(node, 'name');
  let base = null;
  let facets = parseFacets({ children: [] });
  for (const child of node.children) {
    if (isXs(child, 'restriction')) {
      const baseAttr = attrOf(child, 'base');
      if (baseAttr) base = resolveQName(baseAttr, child);
      facets = parseFacets(child);
      break;
    }
  }
  return { kind: 'simple', name, restriction: { base, facets } };
}

function parseAttributeDeclNode(node) {
  const refAttr = attrOf(node, 'ref');
  if (refAttr) {
    const ref = resolveQName(refAttr, node);
    return {
      kind: 'attribute',
      name: ref.local,
      ref,
      typeName: null,
      inlineSimpleType: null,
      use: attrOf(node, 'use') ?? 'optional',
      fixed: attrOf(node, 'fixed'),
      default: attrOf(node, 'default'),
    };
  }
  const name = attrOf(node, 'name');
  if (!name) return null;
  const typeAttr = attrOf(node, 'type');
  let inlineSimpleType = null;
  for (const child of node.children) {
    if (isXs(child, 'simpleType')) {
      inlineSimpleType = parseSimpleTypeNode(child);
      break;
    }
  }
  return {
    kind: 'attribute',
    name,
    ref: null,
    typeName: typeAttr ? resolveQName(typeAttr, node) : null,
    inlineSimpleType,
    use: attrOf(node, 'use') ?? 'optional',
    fixed: attrOf(node, 'fixed'),
    default: attrOf(node, 'default'),
  };
}

function parseElementDeclNode(node) {
  const nameAttr = attrOf(node, 'name');
  const refAttr = attrOf(node, 'ref');
  const ref = refAttr ? resolveQName(refAttr, node) : null;
  const typeAttr = attrOf(node, 'type');
  let inlineSimpleType = null;
  let inlineComplexType = null;
  for (const child of node.children) {
    if (isXs(child, 'simpleType')) inlineSimpleType = parseSimpleTypeNode(child);
    else if (isXs(child, 'complexType')) inlineComplexType = parseComplexTypeNode(child);
  }
  const minOccurs = parseOccurs(attrOf(node, 'minOccurs'), 1);
  const maxOccurs = parseOccurs(attrOf(node, 'maxOccurs'), 1);
  return {
    kind: 'element',
    name: nameAttr ?? (ref ? ref.local : null),
    ref,
    typeName: typeAttr ? resolveQName(typeAttr, node) : null,
    inlineSimpleType,
    inlineComplexType,
    minOccurs,
    maxOccurs,
    fixed: attrOf(node, 'fixed'),
    default: attrOf(node, 'default'),
  };
}

function parseParticleNode(node) {
  const min = parseOccurs(attrOf(node, 'minOccurs'), 1);
  const max = parseOccurs(attrOf(node, 'maxOccurs'), 1);
  if (node.name === 'element') {
    const decl = parseElementDeclNode(node);
    return { kind: 'element', decl, min: decl.minOccurs, max: decl.maxOccurs };
  }
  if (node.name === 'any') {
    return { kind: 'any', min, max };
  }
  if (node.name === 'sequence' || node.name === 'all' || node.name === 'choice') {
    const items = [];
    for (const child of node.children) {
      if (child.ns !== XSD_NS) continue;
      if (['element', 'sequence', 'choice', 'all', 'group', 'any'].includes(child.name)) {
        items.push(parseParticleNode(child));
      }
    }
    return { kind: node.name, items, min, max };
  }
  if (node.name === 'group') {
    const refAttr = attrOf(node, 'ref');
    if (!refAttr) throw new Error('XSD group reference is missing ref');
    return { kind: 'groupRef', ref: resolveQName(refAttr, node), min, max };
  }
  throw new Error(`unsupported XSD particle <${node.name}>`);
}

function parseComplexTypeNode(node) {
  const component = {
    kind: 'complex',
    name: attrOf(node, 'name'),
    abstract: attrOf(node, 'abstract') === 'true',
    mixed: attrOf(node, 'mixed') === 'true',
    extensionBase: null,
    ownContent: null,
    simpleContentBase: null,
    attributes: [],
  };
  const collectAttributes = (parent) => {
    for (const child of parent.children) {
      if (isXs(child, 'attribute')) {
        const decl = parseAttributeDeclNode(child);
        if (decl) component.attributes.push(decl);
      }
    }
  };
  const contentKinds = new Set(['all', 'sequence', 'choice', 'group']);
  for (const child of node.children) {
    if (child.ns !== XSD_NS) continue;
    if (child.name === 'annotation') continue;
    if (contentKinds.has(child.name)) {
      component.ownContent = parseParticleNode(child);
      continue;
    }
    if (child.name === 'attribute') {
      const decl = parseAttributeDeclNode(child);
      if (decl) component.attributes.push(decl);
      continue;
    }
    if (child.name === 'complexContent' || child.name === 'simpleContent') {
      const model = child.children.find((c) => isXs(c, 'extension') || isXs(c, 'restriction'));
      if (!model) continue;
      const baseAttr = attrOf(model, 'base');
      if (baseAttr) {
        if (child.name === 'simpleContent') component.simpleContentBase = resolveQName(baseAttr, model);
        else component.extensionBase = resolveQName(baseAttr, model);
      }
      collectAttributes(model);
      if (child.name === 'complexContent') {
        for (const sub of model.children) {
          if (sub.ns === XSD_NS && contentKinds.has(sub.name)) {
            component.ownContent = parseParticleNode(sub);
            break;
          }
        }
      }
    }
  }
  return component;
}

function parseGroupNode(node) {
  const name = attrOf(node, 'name');
  let content = null;
  for (const child of node.children) {
    if (child.ns === XSD_NS && (child.name === 'all' || child.name === 'sequence' || child.name === 'choice')) {
      content = parseParticleNode(child);
      break;
    }
  }
  return { kind: 'group', name, content };
}

function loadSchema(xsdText) {
  const root = parseXml(xsdText);
  if (!isXs(root, 'schema')) throw new Error('the XSD root element must be xs:schema');
  const schema = {
    targetNamespace: attrOf(root, 'targetNamespace') ?? '',
    elementFormDefault: attrOf(root, 'elementFormDefault') ?? 'unqualified',
    simpleTypes: new Map(),
    complexTypes: new Map(),
    groups: new Map(),
    elements: new Map(),
    attributes: new Map(),
  };
  for (const child of root.children) {
    if (child.ns !== XSD_NS) continue;
    if (child.name === 'simpleType') {
      const component = parseSimpleTypeNode(child);
      if (component.name) schema.simpleTypes.set(component.name, component);
    } else if (child.name === 'complexType') {
      const component = parseComplexTypeNode(child);
      if (component.name) schema.complexTypes.set(component.name, component);
    } else if (child.name === 'group') {
      const group = parseGroupNode(child);
      if (group.name) schema.groups.set(group.name, group);
    } else if (child.name === 'element') {
      const decl = parseElementDeclNode(child);
      if (decl.name) schema.elements.set(decl.name, decl);
    } else if (child.name === 'attribute') {
      const decl = parseAttributeDeclNode(child);
      if (decl?.name) schema.attributes.set(decl.name, decl);
    }
  }
  return schema;
}

// ─── Type resolution and simple-type validation ──────────────────────────────

function resolveTypeRef(qname, schema) {
  if (!qname) return { kind: 'anyType' };
  if (qname.ns === XSD_NS) return { kind: 'builtin', name: qname.local };
  if (qname.ns === schema.targetNamespace) {
    const simple = schema.simpleTypes.get(qname.local);
    if (simple) return { kind: 'simple', component: simple };
    const complex = schema.complexTypes.get(qname.local);
    if (complex) return { kind: 'complex', component: complex };
    throw new Error(`unknown type '${qname.local}'`);
  }
  throw new Error(`unknown type QName '{${qname.ns}}${qname.local}'`);
}

const INTEGER_RANGES = {
  byte: [-128n, 127n],
  short: [-32768n, 32767n],
  int: [-2147483648n, 2147483647n],
  long: [-9223372036854775808n, 9223372036854775807n],
  unsignedByte: [0n, 255n],
  unsignedShort: [0n, 65535n],
  unsignedInt: [0n, 4294967295n],
  unsignedLong: [0n, 18446744073709551615n],
  integer: [null, null],
  nonNegativeInteger: [0n, null],
  positiveInteger: [1n, null],
  nonPositiveInteger: [null, 0n],
  negativeInteger: [null, -1n],
};

const NUMERIC_BUILTINS = new Set([
  ...Object.keys(INTEGER_RANGES),
  'decimal', 'float', 'double',
]);

const DURATION_RE = /^-?P(?=\d|T\d)(?:\d+Y)?(?:\d+M)?(?:\d+D)?(?:T(?=\d)(?:\d+H)?(?:\d+M)?(?:\d+(?:\.\d+)?S)?)?$/;
const DATETIME_RE = /^-?\d{4,}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?$/;

function durationSeconds(value) {
  const match = /^(-?)P(?:(\d+)Y)?(?:(\d+)M)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(value);
  if (!match) return NaN;
  const sign = match[1] === '-' ? -1 : 1;
  const years = Number(match[2] ?? 0);
  const months = Number(match[3] ?? 0);
  const days = Number(match[4] ?? 0);
  const hours = Number(match[5] ?? 0);
  const minutes = Number(match[6] ?? 0);
  const seconds = Number(match[7] ?? 0);
  return sign * (((years * 365 + months * 30 + days) * 24 + hours) * 3600 + minutes * 60 + seconds);
}

function validateBuiltin(value, name, path, errors) {
  const fail = (message) => errors.push(`${path}: ${message}`);
  if (name === 'string' || name === 'normalizedString' || name === 'token'
    || name === 'anyURI' || name === 'language' || name === 'Name'
    || name === 'NMTOKEN' || name === 'anySimpleType' || name === 'anyType') {
    return;
  }
  if (name === 'boolean') {
    if (!/^(?:true|false|1|0)$/.test(value)) fail(`"${value}" is not a valid xs:boolean`);
    return;
  }
  if (Object.prototype.hasOwnProperty.call(INTEGER_RANGES, name)) {
    if (!/^[+-]?\d+$/.test(value)) {
      fail(`"${value}" is not a valid xs:${name}`);
      return;
    }
    let number;
    try { number = BigInt(value); } catch { fail(`"${value}" is not a valid xs:${name}`); return; }
    const [min, max] = INTEGER_RANGES[name];
    if ((min !== null && number < min) || (max !== null && number > max)) {
      fail(`"${value}" is out of range for xs:${name}`);
    }
    return;
  }
  if (name === 'decimal') {
    if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(value)) fail(`"${value}" is not a valid xs:decimal`);
    return;
  }
  if (name === 'float' || name === 'double') {
    if (!/^(?:[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|INF|-INF|NaN)$/.test(value)) {
      fail(`"${value}" is not a valid xs:${name}`);
    }
    return;
  }
  if (name === 'duration') {
    if (!DURATION_RE.test(value)) fail(`"${value}" is not a valid xs:duration`);
    return;
  }
  if (name === 'dateTime') {
    if (!DATETIME_RE.test(value)) fail(`"${value}" is not a valid xs:dateTime`);
    return;
  }
  if (name === 'date') {
    if (!/^-?\d{4,}-\d{2}-\d{2}(?:Z|[+-]\d{2}:\d{2})?$/.test(value)) fail(`"${value}" is not a valid xs:date`);
    return;
  }
  if (name === 'time') {
    if (!/^\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?$/.test(value)) fail(`"${value}" is not a valid xs:time`);
    return;
  }
  if (name === 'ID' || name === 'IDREF' || name === 'NCName') {
    if (!/^[A-Za-z_][A-Za-z0-9._-]*$/.test(value)) fail(`"${value}" is not a valid xs:${name}`);
    return;
  }
  if (name === 'IDREFS' || name === 'ENTITIES' || name === 'NMTOKENS') {
    const parts = value.split(/\s+/).filter(Boolean);
    if (parts.length === 0 || !parts.every((part) => /^[A-Za-z_][A-Za-z0-9._-]*$/.test(part))) {
      fail(`"${value}" is not a valid xs:${name}`);
    }
    return;
  }
  if (name === 'QName') {
    if (!/^[A-Za-z_][A-Za-z0-9._-]*(?::[A-Za-z_][A-Za-z0-9._-]*)?$/.test(value)) {
      fail(`"${value}" is not a valid xs:QName`);
    }
  }
}

function compareValues(primitive, left, right) {
  if (NUMERIC_BUILTINS.has(primitive)) {
    const a = Number(left);
    const b = Number(right);
    if (Number.isNaN(a) || Number.isNaN(b)) return null;
    return a < b ? -1 : a > b ? 1 : 0;
  }
  if (primitive === 'duration') {
    const a = durationSeconds(left);
    const b = durationSeconds(right);
    if (Number.isNaN(a) || Number.isNaN(b)) return null;
    return a < b ? -1 : a > b ? 1 : 0;
  }
  if (primitive === 'dateTime' || primitive === 'date') {
    const a = Date.parse(left);
    const b = Date.parse(right);
    if (Number.isNaN(a) || Number.isNaN(b)) return null;
    return a < b ? -1 : a > b ? 1 : 0;
  }
  return null;
}

function applyFacets(value, facets, primitive, path, errors) {
  const fail = (message) => errors.push(`${path}: ${message}`);
  const length = [...value].length;
  if (facets.length !== null && length !== facets.length) {
    fail(`value length ${length} is not equal to length ${facets.length}`);
  }
  if (facets.minLength !== null && length < facets.minLength) {
    fail(`value length ${length} is less than minLength ${facets.minLength}`);
  }
  if (facets.maxLength !== null && length > facets.maxLength) {
    fail(`value length ${length} is greater than maxLength ${facets.maxLength}`);
  }
  if (facets.enumeration.length > 0 && !facets.enumeration.includes(value)) {
    fail(`value "${value}" is not one of ${facets.enumeration.map((v) => JSON.stringify(v)).join(', ')}`);
  }
  if (facets.pattern.length > 0) {
    const matched = facets.pattern.some((pattern) => {
      try {
        return new RegExp(`^(?:${pattern})$`).test(value);
      } catch {
        return false;
      }
    });
    if (!matched) fail(`value "${value}" does not match pattern ${facets.pattern.join(' | ')}`);
  }
  const checkBound = (boundValue, label, test) => {
    if (boundValue === null) return;
    const cmp = compareValues(primitive, value, boundValue);
    if (cmp === null) return;
    if (test(cmp)) fail(`value "${value}" violates ${label} ${boundValue}`);
  };
  checkBound(facets.minInclusive, 'minInclusive', (cmp) => cmp < 0);
  checkBound(facets.maxInclusive, 'maxInclusive', (cmp) => cmp > 0);
  checkBound(facets.minExclusive, 'minExclusive', (cmp) => cmp <= 0);
  checkBound(facets.maxExclusive, 'maxExclusive', (cmp) => cmp >= 0);
}

function validateSimpleComponent(value, component, schema, path, errors, seen = new Set()) {
  if (seen.has(component)) return null;
  seen.add(component);
  let primitive = 'string';
  const base = component.restriction.base;
  if (base) {
    const baseType = resolveTypeRef(base, schema);
    if (baseType.kind === 'builtin') {
      primitive = baseType.name;
      validateBuiltin(value, primitive, path, errors);
    } else if (baseType.kind === 'simple') {
      primitive = validateSimpleComponent(value, baseType.component, schema, path, errors, seen) ?? 'string';
    } else {
      errors.push(`${path}: simple type restriction base must be a simple type`);
      return null;
    }
  }
  applyFacets(value, component.restriction.facets, primitive, path, errors);
  return primitive;
}

function validateSimpleTypeInfo(value, typeInfo, schema, path, errors) {
  if (typeInfo.kind === 'builtin') {
    validateBuiltin(value, typeInfo.name, path, errors);
    return;
  }
  if (typeInfo.kind === 'simple') {
    validateSimpleComponent(value, typeInfo.component, schema, path, errors, new Set());
  }
}

// ─── Complex type resolution ─────────────────────────────────────────────────

function mergeAttributes(baseAttrs, ownAttrs) {
  const map = new Map();
  for (const attr of baseAttrs) map.set(attr.name, attr);
  for (const attr of ownAttrs) map.set(attr.name, attr);
  return [...map.values()];
}

function resolveComplexType(component, schema, seen = new Set()) {
  if (seen.has(component)) throw new Error('cyclic complex type definition');
  seen.add(component);

  let baseResolved = null;
  if (component.extensionBase) {
    const baseInfo = resolveTypeRef(component.extensionBase, schema);
    if (baseInfo.kind === 'complex') {
      baseResolved = resolveComplexType(baseInfo.component, schema, seen);
    } else if (baseInfo.kind === 'simple' || baseInfo.kind === 'builtin') {
      baseResolved = { attrs: [], content: null, simpleContent: baseInfo, mixed: false };
    } else {
      baseResolved = { attrs: [], content: null, simpleContent: null, mixed: false };
    }
  }

  let baseAttrs = baseResolved?.attrs ?? [];
  let content = component.ownContent ?? null;
  if (baseResolved?.content) {
    content = content
      ? { kind: 'sequence', items: [baseResolved.content, content], min: 1, max: 1 }
      : baseResolved.content;
  }

  let simpleContent = null;
  if (component.simpleContentBase) {
    const baseInfo = resolveTypeRef(component.simpleContentBase, schema);
    if (baseInfo.kind === 'complex') {
      const base = resolveComplexType(baseInfo.component, schema, seen);
      baseAttrs = [...baseAttrs, ...base.attrs];
      simpleContent = base.simpleContent;
    } else {
      simpleContent = baseInfo;
    }
  } else if (baseResolved?.simpleContent) {
    simpleContent = baseResolved.simpleContent;
  }

  return {
    attrs: mergeAttributes(baseAttrs, component.attributes),
    content,
    simpleContent,
    mixed: component.mixed || Boolean(baseResolved?.mixed),
  };
}

function resolveAttributeDecls(attrDecls, schema) {
  return attrDecls.map((decl) => {
    if (!decl.ref) return decl;
    const global = schema.attributes.get(decl.ref.local);
    if (!global) return decl;
    return {
      ...global,
      ...decl,
      name: global.name,
      typeName: decl.typeName ?? global.typeName,
      inlineSimpleType: decl.inlineSimpleType ?? global.inlineSimpleType,
    };
  });
}

function validateAttributes(node, attrDecls, path, schema, errors) {
  const decls = resolveAttributeDecls(attrDecls, schema);
  const byName = new Map(decls.map((decl) => [decl.name, decl]));
  const present = new Set();

  for (const attr of node.attrs) {
    const decl = attr.ns === '' ? byName.get(attr.name) : null;
    if (!decl) {
      const nsNote = attr.ns ? ` in namespace ${attr.ns}` : '';
      errors.push(`${path}/@${attr.name}: unknown attribute${nsNote}`);
      continue;
    }
    present.add(attr.name);
    if (decl.fixed !== null && attr.value !== decl.fixed) {
      errors.push(`${path}/@${attr.name}: value "${attr.value}" must equal fixed value "${decl.fixed}"`);
    }
    if (decl.inlineSimpleType) {
      validateSimpleComponent(attr.value, decl.inlineSimpleType, schema, `${path}/@${attr.name}`, errors, new Set());
    } else if (decl.typeName) {
      const typeInfo = resolveTypeRef(decl.typeName, schema);
      if (typeInfo.kind === 'builtin' || typeInfo.kind === 'simple') {
        validateSimpleTypeInfo(attr.value, typeInfo, schema, `${path}/@${attr.name}`, errors);
      } else {
        errors.push(`${path}/@${attr.name}: attribute type must be a simple type`);
      }
    }
  }

  for (const decl of decls) {
    if (decl.use === 'required' && !present.has(decl.name)) {
      errors.push(`${path}/@${decl.name}: required attribute is missing`);
    }
    if (decl.use === 'prohibited' && present.has(decl.name)) {
      errors.push(`${path}/@${decl.name}: attribute is prohibited`);
    }
  }
}

// ─── Content model matching and diagnostics ──────────────────────────────────

function expectedElement(decl, schema) {
  if (decl.ref) return { name: decl.ref.local, ns: decl.ref.ns };
  return {
    name: decl.name,
    ns: schema.elementFormDefault === 'qualified' ? schema.targetNamespace : '',
  };
}

function childMatchesDecl(child, decl, schema) {
  const expected = expectedElement(decl, schema);
  return child.name === expected.name && child.ns === expected.ns;
}

function matchWithOccurs(particle, children, pos, schema, cont) {
  const min = particle.min ?? 1;
  const max = particle.max ?? 1;
  const loop = (count, currentPos, pairs) => {
    if (count < max) {
      const ok = matchOnce(particle, children, currentPos, schema, (end, added) => {
        if (end === currentPos && added.length === 0) {
          if (count + 1 >= min) return cont(end, pairs.slice());
          return false;
        }
        return loop(count + 1, end, pairs.concat(added));
      });
      if (ok) return true;
    }
    if (count >= min) return cont(currentPos, pairs);
    return false;
  };
  return loop(0, pos, []);
}

function matchSequence(items, index, children, pos, schema, pairs, cont) {
  if (index >= items.length) return cont(pos, pairs);
  return matchWithOccurs(items[index], children, pos, schema, (end, added) => (
    matchSequence(items, index + 1, children, end, schema, pairs.concat(added), cont)
  ));
}

function matchAll(particle, children, pos, schema, cont) {
  const items = particle.items.filter((item) => item.kind === 'element');
  const counts = new Array(items.length).fill(0);
  const pairs = [];
  let cursor = pos;
  while (cursor < children.length) {
    const child = children[cursor];
    let found = -1;
    for (let k = 0; k < items.length; k += 1) {
      if (!childMatchesDecl(child, items[k].decl, schema)) continue;
      if (counts[k] < (items[k].max ?? 1)) {
        found = k;
        break;
      }
    }
    if (found === -1) break;
    counts[found] += 1;
    pairs.push({ node: child, decl: items[found].decl });
    cursor += 1;
  }
  for (let k = 0; k < items.length; k += 1) {
    if (counts[k] < (items[k].min ?? 1)) return false;
  }
  return cont(cursor, pairs);
}

function matchOnce(particle, children, pos, schema, cont) {
  switch (particle.kind) {
    case 'element': {
      if (pos >= children.length) return false;
      const child = children[pos];
      if (!childMatchesDecl(child, particle.decl, schema)) return false;
      return cont(pos + 1, [{ node: child, decl: particle.decl }]);
    }
    case 'any': {
      if (pos >= children.length) return false;
      return cont(pos + 1, [{ node: children[pos], decl: null }]);
    }
    case 'sequence':
      return matchSequence(particle.items, 0, children, pos, schema, [], cont);
    case 'choice': {
      for (const item of particle.items) {
        if (matchWithOccurs(item, children, pos, schema, cont)) return true;
      }
      return false;
    }
    case 'all':
      return matchAll(particle, children, pos, schema, cont);
    case 'groupRef': {
      const group = schema.groups.get(particle.ref.local);
      if (!group || !group.content) return false;
      return matchOnce(group.content, children, pos, schema, cont);
    }
    default:
      return false;
  }
}

function collectElementTypes(particle, schema, seenGroups = new Set()) {
  const result = { any: false, list: [] };
  const visit = (p) => {
    switch (p.kind) {
      case 'element':
        result.list.push(expectedElement(p.decl, schema));
        break;
      case 'any':
        result.any = true;
        break;
      case 'sequence':
      case 'choice':
      case 'all':
        for (const item of p.items) visit(item);
        break;
      case 'groupRef': {
        if (seenGroups.has(p.ref.local)) break;
        seenGroups.add(p.ref.local);
        const group = schema.groups.get(p.ref.local);
        if (group?.content) visit(group.content);
        break;
      }
      default:
        break;
    }
  };
  visit(particle);
  return result;
}

function collectChoiceTypes(choice, schema, out) {
  for (const item of choice.items) {
    if (item.kind === 'element') out.push(expectedElement(item.decl, schema));
    else {
      const info = collectElementTypes(item, schema);
      out.push(...info.list);
    }
  }
}

function collectRequired(particle, schema, seenGroups = new Set()) {
  const required = [];
  const min = particle.min ?? 1;
  if (min < 1) return required;
  switch (particle.kind) {
    case 'element':
      required.push({ kind: 'element', type: expectedElement(particle.decl, schema) });
      break;
    case 'any':
      required.push({ kind: 'any' });
      break;
    case 'sequence':
    case 'all':
      for (const item of particle.items) required.push(...collectRequired(item, schema, seenGroups));
      break;
    case 'choice': {
      const types = [];
      collectChoiceTypes(particle, schema, types);
      if (types.length > 0) required.push({ kind: 'oneOf', types });
      break;
    }
    case 'groupRef': {
      if (seenGroups.has(particle.ref.local)) break;
      seenGroups.add(particle.ref.local);
      const group = schema.groups.get(particle.ref.local);
      if (group?.content) required.push(...collectRequired(group.content, schema, seenGroups));
      break;
    }
    default:
      break;
  }
  return required;
}

function diagnoseFailedContent(node, content, path, schema, errors) {
  const before = errors.length;
  const allowed = collectElementTypes(content, schema);
  const allowedNames = [...new Set(allowed.list.map((entry) => entry.name))];
  for (const child of node.children) {
    if (allowed.any) continue;
    const ok = allowed.list.some((entry) => entry.name === child.name && entry.ns === child.ns);
    if (!ok) {
      const nsNote = child.ns ? ` in namespace ${child.ns}` : '';
      errors.push(`${path}/${child.name}: unknown element${nsNote} (allowed: ${allowedNames.join(', ') || 'none'})`);
    }
  }
  const required = collectRequired(content, schema);
  for (const item of required) {
    if (item.kind === 'any') continue;
    if (item.kind === 'oneOf') {
      const present = node.children.some((child) => item.types.some((type) => type.name === child.name && type.ns === child.ns));
      if (!present) {
        errors.push(`${path}: missing required element (expected one of: ${item.types.map((type) => type.name).join(', ')})`);
      }
    } else {
      const present = node.children.some((child) => child.name === item.type.name && child.ns === item.type.ns);
      if (!present) errors.push(`${path}: missing required element <${item.type.name}>`);
    }
  }
  if (content.kind === 'all') {
    for (const item of content.items) {
      if (item.kind !== 'element') continue;
      const expected = expectedElement(item.decl, schema);
      const max = item.max ?? 1;
      const count = node.children.filter((child) => child.name === expected.name && child.ns === expected.ns).length;
      if (Number.isFinite(max) && count > max) {
        errors.push(`${path}: element <${expected.name}> appears ${count} times, at most ${max} allowed`);
      }
    }
  }
  if (errors.length === before) {
    const found = node.children.map((child) => child.name).join(', ') || 'no children';
    errors.push(`${path}: child elements do not match the schema content model (found: ${found})`);
  }
}

// ─── Element validation ──────────────────────────────────────────────────────

function resolveElementDecl(decl, schema) {
  if (!decl.ref) return decl;
  const global = schema.elements.get(decl.ref.local);
  if (!global) return null;
  return {
    ...global,
    name: decl.ref.local,
    minOccurs: decl.minOccurs,
    maxOccurs: decl.maxOccurs,
    ref: decl.ref,
  };
}

function elementTypeInfo(decl, schema) {
  if (decl.inlineSimpleType) return { kind: 'simple', component: decl.inlineSimpleType };
  if (decl.inlineComplexType) return { kind: 'complex', component: decl.inlineComplexType };
  if (decl.typeName) return resolveTypeRef(decl.typeName, schema);
  return { kind: 'anyType' };
}

function validateContent(node, content, path, schema, errors) {
  let assignment = null;
  const matched = matchWithOccurs(content, node.children, 0, schema, (end, pairs) => {
    if (end !== node.children.length) return false;
    assignment = pairs;
    return true;
  });
  if (matched && assignment) {
    for (const item of assignment) {
      if (item.decl) {
        validateElement(item.node, item.decl, `${path}/${item.node.name}`, schema, errors);
      }
    }
    return;
  }
  diagnoseFailedContent(node, content, path, schema, errors);
}

function validateElement(node, rawDecl, path, schema, errors) {
  const decl = resolveElementDecl(rawDecl, schema);
  if (!decl) {
    errors.push(`${path}: element declaration reference could not be resolved`);
    return;
  }
  const typeInfo = elementTypeInfo(decl, schema);

  if (typeInfo.kind === 'anyType') {
    if (decl.fixed !== null && node.text !== decl.fixed) {
      errors.push(`${path}: value must equal fixed value "${decl.fixed}"`);
    }
    return;
  }

  if (typeInfo.kind === 'simple' || typeInfo.kind === 'builtin') {
    validateAttributes(node, [], path, schema, errors);
    if (node.children.length > 0) {
      errors.push(`${path}: element of a simple type must not contain child elements`);
    }
    if (decl.fixed !== null && node.text !== decl.fixed) {
      errors.push(`${path}: value must equal fixed value "${decl.fixed}"`);
    }
    validateSimpleTypeInfo(node.text, typeInfo, schema, path, errors);
    return;
  }

  const resolved = resolveComplexType(typeInfo.component, schema);
  validateAttributes(node, resolved.attrs, path, schema, errors);

  if (resolved.simpleContent) {
    if (node.children.length > 0) {
      errors.push(`${path}: element with simple content must not contain child elements`);
    }
    if (decl.fixed !== null && node.text !== decl.fixed) {
      errors.push(`${path}: value must equal fixed value "${decl.fixed}"`);
    }
    validateSimpleTypeInfo(node.text, resolved.simpleContent, schema, path, errors);
    return;
  }

  if (decl.fixed !== null && node.text !== decl.fixed) {
    errors.push(`${path}: value must equal fixed value "${decl.fixed}"`);
  }
  if (!resolved.mixed && node.text.trim() !== '') {
    errors.push(`${path}: unexpected text content for an element-only type`);
  }
  if (resolved.content) {
    validateContent(node, resolved.content, path, schema, errors);
  } else if (node.children.length > 0) {
    errors.push(`${path}: element does not allow child elements`);
  }
}

/**
 * Validates an XML document against an XSD document.
 *
 * @param {string} xml
 * @param {string} xsdText
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateXmlAgainstXsd(xml, xsdText) {
  let root;
  try {
    root = parseXml(xml);
  } catch (error) {
    return { ok: false, errors: [`XML is not well-formed: ${error?.message ?? error}`] };
  }

  let schema;
  try {
    schema = loadSchema(xsdText);
  } catch (error) {
    return { ok: false, errors: [`XSD could not be loaded: ${error?.message ?? error}`] };
  }

  const globalDecl = schema.elements.get(root.name);
  if (!globalDecl || root.ns !== schema.targetNamespace) {
    const target = schema.targetNamespace || '(no namespace)';
    return {
      ok: false,
      errors: [`/${root.name}: unexpected root element; expected a global element in namespace ${target}`],
    };
  }

  const errors = [];
  try {
    validateElement(root, globalDecl, `/${root.name}`, schema, errors);
  } catch (error) {
    errors.push(`schema validation error: ${error?.message ?? error}`);
  }
  return { ok: errors.length === 0, errors };
}
