#!/usr/bin/env node
/**
 * Parse a PDF and a PPTX, and import a PPTX of 50 MB, with the parser process of
 * a built server, as the server starts it. Run in the server's directory (the image's /app, or
 * .next/standalone); needs nothing but Node:
 *
 *     docker run --rm -v "$PWD/scripts:/smoke:ro" <image> node /smoke/smoke-test-local-parser.mjs
 *
 * It shows what the unit tests cannot: that the bundle and the native image
 * library are in the image, and that they run on its C library.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';

function pdf() {
  const pixels = deflateSync(Buffer.alloc(40 * 30 * 3, 120)).toString('latin1');
  const content =
    'BT /F1 12 Tf 20 20 Td (Hello from a PDF) Tj ET\nq 100 0 0 100 20 100 cm /Im0 Do Q';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> /XObject << /Im0 6 0 R >> >> >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Type /XObject /Subtype /Image /Width 40 /Height 30 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /Length ${pixels.length} >>\nstream\n${pixels}\nendstream`,
  ];
  let file = '%PDF-1.7\n';
  const offsets = objects.map((body, index) => {
    const offset = file.length;
    file += `${index + 1} 0 obj\n${body}\nendobj\n`;
    return `${String(offset).padStart(10, '0')} 00000 n \n`;
  });
  const start = file.length;
  file += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.join('')}`;
  file += `trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF`;
  return Buffer.from(file, 'latin1');
}

/** A ZIP file whose entries are stored as they are. */
function zip(entries) {
  const files = [];
  const directory = [];
  let offset = 0;
  for (const [name, text] of Object.entries(entries)) {
    const data = Buffer.from(text);
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0);
    common.writeUInt32LE(crc32(data), 10);
    common.writeUInt32LE(data.length, 14);
    common.writeUInt32LE(data.length, 18);
    common.writeUInt16LE(name.length, 22);
    const local = Buffer.concat([Buffer.from('PK\x03\x04'), common, Buffer.from(name), data]);
    const rest = Buffer.alloc(14);
    rest.writeUInt32LE(offset, 10);
    directory.push(
      Buffer.concat([Buffer.from('PK\x01\x02\x14\x00'), common, rest, Buffer.from(name)]),
    );
    files.push(local);
    offset += local.length;
  }
  const central = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.write('PK\x05\x06', 'latin1');
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...files, central, end]);
}

/** A presentation of one slide, with `pictures` on it. */
function pptx(pictures = []) {
  const office = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const drawing = 'http://schemas.openxmlformats.org/drawingml/2006/main';
  const presentation = 'http://schemas.openxmlformats.org/presentationml/2006/main';
  const namespaces = `xmlns:a="${drawing}" xmlns:r="${office}" xmlns:p="${presentation}"`;
  const relationships = (...targets) =>
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${targets
      .map(
        ([target, type], index) =>
          `<Relationship Id="rId${index + 1}" Type="${office}/${type}" Target="${target}"/>`,
      )
      .join('')}</Relationships>`;
  const images = pictures.map(
    (_, index) =>
      `<p:pic><p:nvPicPr><p:cNvPr id="${index + 3}" name="Picture"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="rId${index + 1}"/><a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="914400" cy="914400"/></a:xfrm><a:prstGeom prst="rect"/></p:spPr></p:pic>`,
  );
  return zip({
    '[Content_Types].xml':
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/></Types>',
    '_rels/.rels': relationships(['ppt/presentation.xml', 'officeDocument']),
    'ppt/presentation.xml': `<p:presentation ${namespaces}><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst><p:sldSz cx="9144000" cy="5143500"/></p:presentation>`,
    'ppt/_rels/presentation.xml.rels': relationships(['slides/slide1.xml', 'slide']),
    'ppt/slides/slide1.xml': `<p:sld ${namespaces}><p:cSld><p:spTree><p:nvGrpSpPr/><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id="2" name="Text"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:p><a:r><a:t>Hello from a PPTX</a:t></a:r></a:p></p:txBody></p:sp>${images.join('')}</p:spTree></p:cSld></p:sld>`,
    'ppt/slides/_rels/slide1.xml.rels': relationships(
      ...pictures.map((_, index) => [`../media/image${index + 1}.png`, 'image']),
    ),
    ...Object.fromEntries(
      pictures.map((bytes, index) => [`ppt/media/image${index + 1}.png`, bytes]),
    ),
  });
}

async function parse(input, job) {
  const directory = await mkdtemp(join(tmpdir(), 'local-parser-smoke-'));
  try {
    await writeFile(join(directory, 'input'), input);
    await writeFile(join(directory, 'job.json'), JSON.stringify(job));
    const child = spawn(
      process.execPath,
      [join(process.cwd(), 'lib/document/local-parser/dist/process.mjs'), directory, '1536'],
      { env: { PATH: process.env.PATH }, stdio: ['pipe', 'inherit', 'inherit'] },
    );
    const [code] = await once(child, 'exit');
    assert.equal(code, 0);
    const report = JSON.parse(await readFile(join(directory, 'report.json'), 'utf8'));
    assert.ok(report.ok, report.error?.message);
    return { ...report.result, output: await readFile(join(directory, 'output'), 'latin1') };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

for (const derivedImages of [false, true]) {
  const parsed = await parse(pdf(), { kind: 'pdf', textOnly: false, derivedImages });
  assert.equal(parsed.images.length, 1);
  assert.match(parsed.output, derivedImages ? /^data:image\/webp/ : /^data:image\/png/);
  assert.match(parsed.output, /Hello from a PDF$/);
}
const slides = await parse(pptx(), { kind: 'pptx' });
assert.equal(slides.pageCount, 1);
assert.match(slides.output, /Hello from a PPTX/);

const pictures = Array.from({ length: 10 }, () => randomBytes(5_000_000));
const imported = await parse(pptx(pictures), { kind: 'pptx-slides' });
assert.equal(imported.pageCount, 1);
assert.deepEqual(
  imported.media.map(({ mimeType, bytes }) => [mimeType, bytes]),
  pictures.map((bytes) => ['image/png', bytes.length]),
);
const media = Buffer.concat(pictures).toString('latin1');
assert.ok(imported.output.startsWith(media));
const { elements } = JSON.parse(imported.output.slice(media.length));
assert.equal(elements.filter(({ type }) => type === 'image').length, pictures.length);

// What the container used at most, this script's copies of the file included.
const peak = await readFile('/sys/fs/cgroup/memory.peak', 'utf8').catch(() => null);
if (peak) console.log(`Peak memory: ${Math.round(Number(peak) / 1024 / 1024)} MB`);
console.log(
  `Parsed a PDF and a PPTX, and imported a PPTX of 50 MB, on ${process.platform} ${process.arch}, Node ${process.version}`,
);
