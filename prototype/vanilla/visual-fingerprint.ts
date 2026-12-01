export type VisualMetrics = {
  fingerprint: string;
  meanLuma: number;
  contrast: number;
};

const TARGET_W = 16;
const TARGET_H = 9;

type HuffmanTable = {
  codes: Map<number, number>;
  maxLen: number;
};

type Component = {
  id: number;
  h: number;
  v: number;
  qTableId: number;
  dcTable: number;
  acTable: number;
  pred: number;
};

function clampByte(value: number): number {
  if (value <= 0) return 0;
  if (value >= 255) return 255;
  return value | 0;
}

function encodeFingerprint(values: Uint8Array): string {
  let raw = '';
  for (let i = 0; i < values.length; i += 1) raw += String.fromCharCode(values[i]);
  return btoa(raw);
}

function buildHuffmanTable(counts: Uint8Array, symbols: Uint8Array): HuffmanTable {
  const codes = new Map<number, number>();
  let code = 0;
  let symIdx = 0;
  let maxLen = 0;
  for (let len = 1; len <= 16; len += 1) {
    const count = counts[len - 1];
    if (count > 0) maxLen = len;
    for (let i = 0; i < count; i += 1) {
      if (symIdx >= symbols.length) break;
      // Pack (len << 16) | code as a unique key
      codes.set((len << 16) | code, symbols[symIdx]);
      code += 1;
      symIdx += 1;
    }
    code <<= 1;
  }
  return { codes, maxLen };
}

class JpegBitReader {
  private data: Uint8Array;
  private offset: number;
  private bitBuf = 0;
  private bitCount = 0;
  private hitEnd = false;

  constructor(data: Uint8Array, offset: number) {
    this.data = data;
    this.offset = offset;
  }

  private nextByte(): number {
    while (this.offset < this.data.length) {
      const b = this.data[this.offset++];
      if (b !== 0xff) return b;
      // Skip fill 0xFF bytes
      let marker = 0xff;
      while (this.offset < this.data.length && marker === 0xff) {
        marker = this.data[this.offset++];
      }
      if (marker === 0x00) return 0xff; // Byte-stuffed 0xFF
      // Rewind before non-stuffed marker so caller can inspect it
      this.offset -= 2;
      this.hitEnd = true;
      return 0;
    }
    this.hitEnd = true;
    return 0;
  }

  readBit(): number {
    if (this.bitCount === 0) {
      this.bitBuf = this.nextByte();
      this.bitCount = 8;
    }
    this.bitCount -= 1;
    return (this.bitBuf >> this.bitCount) & 1;
  }

  readBits(n: number): number {
    let val = 0;
    for (let i = 0; i < n; i += 1) {
      val = (val << 1) | this.readBit();
    }
    return val;
  }

  decodeHuffman(table: HuffmanTable): number {
    let code = 0;
    for (let len = 1; len <= table.maxLen; len += 1) {
      code = (code << 1) | this.readBit();
      const sym = table.codes.get((len << 16) | code);
      if (sym !== undefined) return sym;
    }
    return -1;
  }

  receiveExtend(bits: number): number {
    if (bits === 0) return 0;
    const val = this.readBits(bits);
    const threshold = 1 << (bits - 1);
    return val < threshold ? val - ((1 << bits) - 1) : val;
  }

  alignAndConsumeRestart(): boolean {
    this.bitBuf = 0;
    this.bitCount = 0;
    this.hitEnd = false;
    while (this.offset + 1 < this.data.length) {
      if (this.data[this.offset] === 0xff) {
        let p = this.offset + 1;
        while (p < this.data.length && this.data[p] === 0xff) p += 1;
        if (p < this.data.length && this.data[p] >= 0xd0 && this.data[p] <= 0xd7) {
          this.offset = p + 1;
          return true;
        }
        return false;
      }
      this.offset += 1;
    }
    return false;
  }

  isEnded(): boolean {
    return this.hitEnd;
  }
}

/**
 * Extracts an 8x8-block DC luminance grid from a baseline (SOF0/SOF1) or
 * progressive (SOF2 first DC scan) JPEG without full IDCT or external deps.
 */
function decodeJpegDcLuminance(bytes: ArrayBuffer): { grid: Uint8Array; width: number; height: number } | null {
  const data = new Uint8Array(bytes);
  if (data.length < 4 || data[0] !== 0xff || data[1] !== 0xd8) return null;

  const qtDc = new Map<number, number>();
  const dcTables = new Map<number, HuffmanTable>();
  const acTables = new Map<number, HuffmanTable>();
  let restartInterval = 0;
  let width = 0;
  let height = 0;
  let isProgressive = false;
  const components: Component[] = [];
  let maxH = 1;
  let maxV = 1;

  let offset = 2;
  while (offset + 1 < data.length) {
    if (data[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    while (offset < data.length && data[offset] === 0xff) offset += 1;
    if (offset >= data.length) break;
    const marker = data[offset++];

    if (marker === 0xd9) break; // EOI
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (offset + 2 > data.length) break;
    const segLen = (data[offset] << 8) | data[offset + 1];
    if (segLen < 2 || offset + segLen > data.length) break;
    const segStart = offset + 2;
    const segEnd = offset + segLen;

    if (marker === 0xdb) {
      // DQT — we only need entry 0 (DC quantization step) per table
      let p = segStart;
      while (p < segEnd) {
        const pqTq = data[p++];
        const precision = pqTq >> 4;
        const tableId = pqTq & 0x0f;
        const entrySize = precision === 0 ? 1 : 2;
        if (p + 64 * entrySize > segEnd) break;
        const dcQuant = precision === 0 ? data[p] : (data[p] << 8) | data[p + 1];
        qtDc.set(tableId, dcQuant || 1);
        p += 64 * entrySize;
      }
    } else if (marker === 0xc4) {
      // DHT
      let p = segStart;
      while (p + 17 <= segEnd) {
        const tcTh = data[p++];
        const tableClass = tcTh >> 4; // 0 = DC, 1 = AC
        const tableId = tcTh & 0x0f;
        const counts = data.subarray(p, p + 16);
        p += 16;
        let total = 0;
        for (let i = 0; i < 16; i += 1) total += counts[i];
        if (p + total > segEnd) break;
        const symbols = data.subarray(p, p + total);
        p += total;
        const table = buildHuffmanTable(counts, symbols);
        if (tableClass === 0) dcTables.set(tableId, table);
        else acTables.set(tableId, table);
      }
    } else if (marker === 0xdd) {
      // DRI
      if (segStart + 2 <= segEnd) restartInterval = (data[segStart] << 8) | data[segStart + 1];
    } else if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      // SOF0 / SOF1 / SOF2
      isProgressive = marker === 0xc2;
      if (segStart + 6 > segEnd) return null;
      const samplePrecision = data[segStart];
      if (samplePrecision !== 8) return null;
      height = (data[segStart + 1] << 8) | data[segStart + 2];
      width = (data[segStart + 3] << 8) | data[segStart + 4];
      const numComp = data[segStart + 5];
      if (!width || !height || !numComp || segStart + 6 + numComp * 3 > segEnd) return null;
      components.length = 0;
      maxH = 1;
      maxV = 1;
      let p = segStart + 6;
      for (let i = 0; i < numComp; i += 1) {
        const id = data[p++];
        const hv = data[p++];
        const qTableId = data[p++];
        const h = Math.max(1, hv >> 4);
        const v = Math.max(1, hv & 0x0f);
        if (h > maxH) maxH = h;
        if (v > maxV) maxV = v;
        components.push({ id, h, v, qTableId, dcTable: 0, acTable: 0, pred: 0 });
      }
    } else if (marker === 0xda) {
      // SOS
      if (!components.length || segStart + 4 > segEnd) return null;
      const ns = data[segStart];
      if (segStart + 1 + ns * 2 + 3 > segEnd) return null;
      let p = segStart + 1;
      const scanComps: Component[] = [];
      for (let i = 0; i < ns; i += 1) {
        const cs = data[p++];
        const tdTa = data[p++];
        const comp = components.find((c) => c.id === cs);
        if (!comp) return null;
        comp.dcTable = tdTa >> 4;
        comp.acTable = tdTa & 0x0f;
        comp.pred = 0;
        scanComps.push(comp);
      }
      const ss = data[p++];
      const se = data[p++];
      const ahAl = data[p++];
      const ah = ahAl >> 4;
      const al = ahAl & 0x0f;

      const yComp = components[0];
      const hasY = scanComps.includes(yComp);
      // Only decode scans containing Y's initial DC coefficients
      if (!hasY || ss !== 0 || ah !== 0) {
        offset = segEnd;
        continue;
      }

      const yQt0 = qtDc.get(yComp.qTableId) ?? 16;
      const reader = new JpegBitReader(data, segEnd);

      const decodeBlock = (comp: Component): number | null => {
        const dcTable = dcTables.get(comp.dcTable);
        if (!dcTable) return null;
        const s = reader.decodeHuffman(dcTable);
        if (s < 0 || s > 15) return null;
        const diff = reader.receiveExtend(s);
        comp.pred += diff;
        const dcVal = comp.pred << al;

        if (!isProgressive && se > 0) {
          const acTable = acTables.get(comp.acTable);
          if (!acTable) return null;
          let k = 1;
          while (k <= se) {
            const rs = reader.decodeHuffman(acTable);
            if (rs < 0) return null;
            if (rs === 0x00) break; // EOB
            const run = rs >> 4;
            const size = rs & 0x0f;
            if (size === 0) {
              if (run === 15) k += 16; // ZRL
              else break;
            } else {
              k += run;
              if (k > se) break;
              reader.readBits(size);
              k += 1;
            }
          }
        }
        return dcVal;
      };

      const mcuW = maxH * 8;
      const mcuH = maxV * 8;
      const mcuCols = Math.ceil(width / mcuW);
      const mcuRows = Math.ceil(height / mcuH);
      const gridW = ns === 1 ? Math.ceil((width * yComp.h) / (maxH * 8)) : mcuCols * yComp.h;
      const gridH = ns === 1 ? Math.ceil((height * yComp.v) / (maxV * 8)) : mcuRows * yComp.v;
      if (gridW <= 0 || gridH <= 0 || gridW * gridH > 200_000) return null;
      const grid = new Uint8Array(gridW * gridH);

      let mcuCount = 0;
      const totalMcuCols = ns === 1 ? gridW : mcuCols;
      const totalMcuRows = ns === 1 ? gridH : mcuRows;

      for (let mr = 0; mr < totalMcuRows; mr += 1) {
        for (let mc = 0; mc < totalMcuCols; mc += 1) {
          if (restartInterval > 0 && mcuCount > 0 && mcuCount % restartInterval === 0) {
            for (const c of scanComps) c.pred = 0;
            reader.alignAndConsumeRestart();
          }
          if (ns === 1) {
            const dc = decodeBlock(yComp);
            if (dc === null) return null;
            grid[mr * gridW + mc] = clampByte(Math.round((dc * yQt0) / 8 + 128));
          } else {
            for (const comp of scanComps) {
              for (let bv = 0; bv < comp.v; bv += 1) {
                for (let bh = 0; bh < comp.h; bh += 1) {
                  const dc = decodeBlock(comp);
                  if (dc === null) return null;
                  if (comp === yComp) {
                    const gx = mc * yComp.h + bh;
                    const gy = mr * yComp.v + bv;
                    if (gx < gridW && gy < gridH) {
                      grid[gy * gridW + gx] = clampByte(Math.round((dc * yQt0) / 8 + 128));
                    }
                  }
                }
              }
            }
          }
          mcuCount += 1;
          if (reader.isEnded() && mr < totalMcuRows - 1) return null;
        }
      }
      return { grid, width: gridW, height: gridH };
    }

    offset = segEnd;
  }

  return null;
}

function downsampleGrid(src: Uint8Array, srcW: number, srcH: number, dstW: number, dstH: number): Uint8Array {
  const out = new Uint8Array(dstW * dstH);
  for (let dy = 0; dy < dstH; dy += 1) {
    const y0 = Math.floor((dy * srcH) / dstH);
    const y1 = Math.max(y0 + 1, Math.floor(((dy + 1) * srcH) / dstH));
    for (let dx = 0; dx < dstW; dx += 1) {
      const x0 = Math.floor((dx * srcW) / dstW);
      const x1 = Math.max(x0 + 1, Math.floor(((dx + 1) * srcW) / dstW));
      let sum = 0;
      let count = 0;
      for (let sy = y0; sy < Math.min(y1, srcH); sy += 1) {
        const rowOffset = sy * srcW;
        for (let sx = x0; sx < Math.min(x1, srcW); sx += 1) {
          sum += src[rowOffset + sx];
          count += 1;
        }
      }
      out[dy * dstW + dx] = count ? clampByte(Math.round(sum / count)) : 0;
    }
  }
  return out;
}

export function measureRawVisual(bytes: ArrayBuffer, contentType: string): VisualMetrics | null {
  try {
    const type = contentType.toLowerCase();
    if (!type.includes('jpeg') && !type.includes('jpg')) return null;
    const decoded = decodeJpegDcLuminance(bytes);
    if (!decoded) return null;
    const pixels = downsampleGrid(decoded.grid, decoded.width, decoded.height, TARGET_W, TARGET_H);
    let sum = 0;
    for (let i = 0; i < pixels.length; i += 1) sum += pixels[i];
    const meanLuma = sum / pixels.length;
    let variance = 0;
    for (let i = 0; i < pixels.length; i += 1) {
      const d = pixels[i] - meanLuma;
      variance += d * d;
    }
    const contrast = Math.sqrt(variance / pixels.length);
    return {
      fingerprint: encodeFingerprint(pixels),
      meanLuma: Number(meanLuma.toFixed(3)),
      contrast: Number(contrast.toFixed(3)),
    };
  } catch {
    return null;
  }
}
