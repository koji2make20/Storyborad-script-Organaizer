import JSZip from 'jszip';
import { COLUMN_LABELS, type DesktopMediaState, type MediaCut } from './media-model';
import { createStoryboardLayout, drawStoryboardHeader, drawStoryboardRow, STORYBOARD_FONT, type StoryboardLayoutOptions, type StoryboardRow } from './storyboard-model';
export { wrapStoryboardText } from './storyboard-model';

export type StoryboardExportOptions = StoryboardLayoutOptions & {
  cuts: MediaCut[]; media: DesktopMediaState; name: string; rowsPerPage?: number;
};
const xml = (value: string) => value.replace(/[<>&"']/g, character => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[character]!);
const safeName = (value: string) => value.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim() || 'コンテ';
const canvasBlob = (canvas: HTMLCanvasElement) => new Promise<Blob>((resolve, reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('コンテ画像を生成できませんでした。')), 'image/png'));

/** PNG sheets use the same all-layer compositor and rows as the live preview. */
export async function exportStoryboardPages(options: StoryboardExportOptions): Promise<Blob> {
  const layout = await createStoryboardLayout(options.cuts, options.media, options);
  const rowsPerPage = options.rowsPerPage === 5 ? 5 : 6;
  const margin = 40, titleHeight = 62, headerHeight = 40, footer = 34;
  const width = Math.ceil(layout.width + margin * 2), height = Math.ceil(margin + titleHeight + headerHeight + layout.rowHeight * rowsPerPage + footer);
  if (width * height > 64_000_000) throw new Error('コンテ画像が大きすぎます。ブロックサイズを小さくしてください。');
  const pages = Math.max(1, Math.ceil(layout.rows.length / rowsPerPage)), zip = new JSZip();
  for (let page = 0; page < pages; page++) {
    const canvas = document.createElement('canvas'); canvas.width = width; canvas.height = height;
    const context = canvas.getContext('2d'); if (!context) throw new Error('コンテ画像を生成できませんでした。');
    context.fillStyle = '#fff'; context.fillRect(0, 0, width, height); context.textBaseline = 'top'; context.fillStyle = '#182e3c'; context.font = `bold 26px ${STORYBOARD_FONT}`;
    context.fillText(options.name || 'コンテ', margin, margin, layout.width - 150); context.font = `18px ${STORYBOARD_FONT}`; context.textAlign = 'right'; context.fillText(`${page + 1} / ${pages}`, margin + layout.width, margin + 5); context.textAlign = 'left';
    context.save(); context.translate(margin, margin + titleHeight); drawStoryboardHeader(context, layout, headerHeight); context.restore();
    for (let slot = 0; slot < rowsPerPage; slot++) {
      const row: StoryboardRow = layout.rows[page * rowsPerPage + slot] ?? { id: 'padding', panelId: '', cutId: null, cutName: '', blank: false, kind: 'text', cut: [], action: [], dialogue: [], duration: [], continued: false };
      context.save(); context.translate(margin, margin + titleHeight + headerHeight + slot * layout.rowHeight); drawStoryboardRow(context, row, options.media, layout); context.restore();
    }
    context.font = `13px ${STORYBOARD_FONT}`; context.fillStyle = '#637783'; context.fillText('尺：秒＋フレーム（24fps）', margin, height - 23);
    zip.file(`${safeName(options.name)}_${String(page + 1).padStart(2, '0')}.png`, await canvasBlob(canvas)); canvas.width = canvas.height = 1;
  }
  return zip.generateAsync({ type: 'blob', mimeType: 'application/zip' });
}

/** XLSX embeds the exact rendered rows, including compositing and wide PAN frames.
 * Text also remains in the underlying cells for searching/copying in Excel.
 */
export async function exportStoryboardWorkbook(options: StoryboardExportOptions): Promise<Blob> {
  const layout = await createStoryboardLayout(options.cuts, options.media, { ...options, blockHeight: Math.min(options.blockHeight ?? 420, 545) });
  const { rows, columns, widths, rowHeight, fontSize } = layout;
  const rowsPerPage = options.rowsPerPage === 5 ? 5 : 6, zip = new JSZip();
  const spreadsheetNs = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main', relNs = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships', packageRelNs = 'http://schemas.openxmlformats.org/package/2006/relationships';
  const drawingNs = 'http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing', artNs = 'http://schemas.openxmlformats.org/drawingml/2006/main';
  const letter = (index: number) => String.fromCharCode(65 + index);
  const cell = (value: string, column: number, row: number, style: number) => `<c r="${letter(column)}${row}" s="${style}" t="inlineStr"><is><t xml:space="preserve">${xml(value)}</t></is></c>`;
  const header = `<row r="1" ht="28" customHeight="1">${columns.map((column, index) => cell(COLUMN_LABELS[column], index, 1, 1)).join('')}</row>`;
  const body = rows.map((row, index) => `<row r="${index + 2}" ht="${Math.min(409, rowHeight * .75)}" customHeight="1">${columns.map((column, columnIndex) => cell(column === 'image' || row.blank ? '' : row[column].join('\n'), columnIndex, index + 2, 2)).join('')}</row>`).join('');
  const relationships: string[] = [], anchors: string[] = [];
  for (const [index, row] of rows.entries()) {
    const canvas = document.createElement('canvas'); canvas.width = Math.ceil(layout.width); canvas.height = Math.ceil(rowHeight);
    drawStoryboardRow(canvas.getContext('2d')!, row, options.media, layout);
    const picture = index + 1;
    zip.file(`xl/media/image${picture}.png`, canvas.toDataURL('image/png').split(',')[1], { base64: true });
    relationships.push(`<Relationship Id="rId${picture}" Type="${relNs}/image" Target="../media/image${picture}.png"/>`);
    anchors.push(`<xdr:twoCellAnchor editAs="twoCell"><xdr:from><xdr:col>0</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${index + 1}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from><xdr:to><xdr:col>${columns.length}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${index + 2}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to><xdr:pic><xdr:nvPicPr><xdr:cNvPr id="${picture}" name="${xml(row.blank ? '空白マスの縦線' : `カット${row.cutName} ${row.sampleLabel ?? row.kind}`)}"/><xdr:cNvPicPr><a:picLocks noChangeAspect="1"/></xdr:cNvPicPr></xdr:nvPicPr><xdr:blipFill><a:blip r:embed="rId${picture}"/><a:stretch><a:fillRect/></a:stretch></xdr:blipFill><xdr:spPr><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></xdr:spPr></xdr:pic><xdr:clientData/></xdr:twoCellAnchor>`);
    canvas.width = canvas.height = 1;
  }
  zip.file('[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${anchors.length ? '<Override PartName="/xl/drawings/drawing1.xml" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/>' : ''}</Types>`);
  zip.file('_rels/.rels', `<Relationships xmlns="${packageRelNs}"><Relationship Id="rId1" Type="${relNs}/officeDocument" Target="xl/workbook.xml"/></Relationships>`);
  zip.file('xl/workbook.xml', `<workbook xmlns="${spreadsheetNs}" xmlns:r="${relNs}"><sheets><sheet name="コンテ" sheetId="1" r:id="rId1"/></sheets><definedNames><definedName name="_xlnm.Print_Titles" localSheetId="0">'コンテ'!$1:$1</definedName></definedNames></workbook>`);
  zip.file('xl/_rels/workbook.xml.rels', `<Relationships xmlns="${packageRelNs}"><Relationship Id="rId1" Type="${relNs}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${relNs}/styles" Target="styles.xml"/></Relationships>`);
  zip.file('xl/styles.xml', `<styleSheet xmlns="${spreadsheetNs}"><fonts count="2"><font><sz val="${fontSize * .75}"/><name val="Yu Gothic"/></font><font><b/><sz val="12"/><name val="Yu Gothic"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFE6EDF1"/><bgColor indexed="64"/></patternFill></fill></fills><borders count="2"><border/><border><left style="thin"><color rgb="FF8799A3"/></left><right style="thin"><color rgb="FF8799A3"/></right><top style="thin"><color rgb="FF8799A3"/></top><bottom style="thin"><color rgb="FF8799A3"/></bottom></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="3"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf><xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`);
  const breaks = Array.from({ length: Math.max(0, Math.ceil(rows.length / rowsPerPage) - 1) }, (_, index) => `<brk id="${(index + 1) * rowsPerPage + 1}" min="0" max="16383" man="1"/>`);
  zip.file('xl/worksheets/sheet1.xml', `<worksheet xmlns="${spreadsheetNs}" xmlns:r="${relNs}"><sheetPr><pageSetUpPr fitToPage="1"/></sheetPr><dimension ref="A1:${letter(columns.length - 1)}${rows.length + 1}"/><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><sheetFormatPr defaultRowHeight="20"/><cols>${columns.map((column, index) => `<col min="${index + 1}" max="${index + 1}" width="${(widths[column] - 5) / 7}" customWidth="1"/>`).join('')}</cols><sheetData>${header}${body}</sheetData><pageMargins left="0.25" right="0.25" top="0.4" bottom="0.4" header="0.2" footer="0.2"/><pageSetup paperSize="9" orientation="portrait" fitToWidth="1" fitToHeight="0"/>${breaks.length ? `<rowBreaks count="${breaks.length}" manualBreakCount="${breaks.length}">${breaks.join('')}</rowBreaks>` : ''}${anchors.length ? '<drawing r:id="rId1"/>' : ''}</worksheet>`);
  if (anchors.length) {
    zip.file('xl/worksheets/_rels/sheet1.xml.rels', `<Relationships xmlns="${packageRelNs}"><Relationship Id="rId1" Type="${relNs}/drawing" Target="../drawings/drawing1.xml"/></Relationships>`);
    zip.file('xl/drawings/drawing1.xml', `<xdr:wsDr xmlns:xdr="${drawingNs}" xmlns:a="${artNs}" xmlns:r="${relNs}">${anchors.join('')}</xdr:wsDr>`);
    zip.file('xl/drawings/_rels/drawing1.xml.rels', `<Relationships xmlns="${packageRelNs}">${relationships.join('')}</Relationships>`);
  }
  return zip.generateAsync({ type: 'blob', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
}
