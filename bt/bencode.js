'use strict';

class BencodeParser {
  constructor(input) {
    this.buffer = Buffer.isBuffer(input) ? input : Buffer.from(input);
    this.offset = 0;
  }

  parse() {
    const node = this.parseNode();
    if (this.offset !== this.buffer.length) {
      throw new Error(`Trailing bencode data at byte ${this.offset}`);
    }
    return node;
  }

  parseNode() {
    if (this.offset >= this.buffer.length) {
      throw new Error('Unexpected end of bencode data');
    }

    const start = this.offset;
    const token = this.buffer[this.offset];

    if (token === 0x69) return this.parseInteger(start); // i
    if (token === 0x6c) return this.parseList(start); // l
    if (token === 0x64) return this.parseDict(start); // d
    if (token >= 0x30 && token <= 0x39) return this.parseBytes(start); // 0-9

    throw new Error(`Invalid bencode token at byte ${this.offset}`);
  }

  parseInteger(start) {
    this.offset += 1; // skip i
    const end = this.buffer.indexOf(0x65, this.offset); // e
    if (end === -1) {
      throw new Error('Unterminated bencode integer');
    }

    const raw = this.buffer.subarray(this.offset, end).toString('ascii');
    if (!/^-?(0|[1-9]\d*)$/.test(raw)) {
      throw new Error(`Invalid bencode integer: ${raw}`);
    }

    const value = Number(raw);
    if (!Number.isSafeInteger(value)) {
      throw new Error(`Integer outside safe JS range: ${raw}`);
    }

    this.offset = end + 1;
    return {
      type: 'int',
      value,
      start,
      end: this.offset,
    };
  }

  parseBytes(start) {
    const colon = this.buffer.indexOf(0x3a, this.offset); // :
    if (colon === -1) {
      throw new Error('Invalid byte string length in bencode');
    }

    const lenRaw = this.buffer.subarray(this.offset, colon).toString('ascii');
    if (!/^(0|[1-9]\d*)$/.test(lenRaw)) {
      throw new Error(`Invalid byte string length: ${lenRaw}`);
    }

    const length = Number(lenRaw);
    if (!Number.isSafeInteger(length)) {
      throw new Error(`Byte string length too large: ${lenRaw}`);
    }

    const valueStart = colon + 1;
    const valueEnd = valueStart + length;
    if (valueEnd > this.buffer.length) {
      throw new Error('Byte string exceeds input bounds');
    }

    this.offset = valueEnd;
    return {
      type: 'bytes',
      value: this.buffer.subarray(valueStart, valueEnd),
      start,
      end: this.offset,
    };
  }

  parseList(start) {
    this.offset += 1; // skip l
    const items = [];
    const value = [];

    while (true) {
      if (this.offset >= this.buffer.length) {
        throw new Error('Unterminated bencode list');
      }
      if (this.buffer[this.offset] === 0x65) {
        this.offset += 1; // skip e
        break;
      }
      const child = this.parseNode();
      items.push(child);
      value.push(child.value);
    }

    return {
      type: 'list',
      value,
      items,
      start,
      end: this.offset,
    };
  }

  parseDict(start) {
    this.offset += 1; // skip d
    const items = [];
    const value = {};

    while (true) {
      if (this.offset >= this.buffer.length) {
        throw new Error('Unterminated bencode dictionary');
      }
      if (this.buffer[this.offset] === 0x65) {
        this.offset += 1; // skip e
        break;
      }

      const keyNode = this.parseBytes(this.offset);
      const key = keyNode.value.toString('utf8');
      const valueNode = this.parseNode();

      items.push({
        key,
        keyRaw: keyNode.value,
        keyStart: keyNode.start,
        keyEnd: keyNode.end,
        valueNode,
      });

      value[key] = valueNode.value;
    }

    return {
      type: 'dict',
      value,
      items,
      start,
      end: this.offset,
    };
  }
}

function decodeNode(input) {
  const parser = new BencodeParser(input);
  return parser.parse();
}

function decode(input) {
  return decodeNode(input).value;
}

function decodePrefixNode(input) {
  const parser = new BencodeParser(input);
  const node = parser.parseNode();
  return {
    node,
    offset: parser.offset,
  };
}

function encode(value) {
  if (Buffer.isBuffer(value)) {
    return Buffer.concat([
      Buffer.from(String(value.length), 'ascii'),
      Buffer.from(':', 'ascii'),
      value,
    ]);
  }

  if (typeof value === 'string') {
    const buf = Buffer.from(value, 'utf8');
    return Buffer.concat([
      Buffer.from(String(buf.length), 'ascii'),
      Buffer.from(':', 'ascii'),
      buf,
    ]);
  }

  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      throw new Error(`Cannot bencode non-safe integer: ${value}`);
    }
    return Buffer.from(`i${value}e`, 'ascii');
  }

  if (typeof value === 'bigint') {
    return Buffer.from(`i${value.toString()}e`, 'ascii');
  }

  if (Array.isArray(value)) {
    const parts = [Buffer.from('l', 'ascii')];
    for (const item of value) {
      parts.push(encode(item));
    }
    parts.push(Buffer.from('e', 'ascii'));
    return Buffer.concat(parts);
  }

  if (value && typeof value === 'object') {
    const keys = Object.keys(value).sort((a, b) => {
      const ab = Buffer.from(a, 'utf8');
      const bb = Buffer.from(b, 'utf8');
      return Buffer.compare(ab, bb);
    });

    const parts = [Buffer.from('d', 'ascii')];
    for (const key of keys) {
      parts.push(encode(key));
      parts.push(encode(value[key]));
    }
    parts.push(Buffer.from('e', 'ascii'));
    return Buffer.concat(parts);
  }

  throw new Error(`Unsupported bencode type: ${typeof value}`);
}

module.exports = {
  BencodeParser,
  decodeNode,
  decodePrefixNode,
  decode,
  encode,
};
