"use client";

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import JSZip from "jszip";
import { jsPDF } from "jspdf";
import { ArrayBufferTarget, Muxer } from "mp4-muxer";
import StoryboardMode, { type StoryboardTextEdit } from './StoryboardMode';
import MovieMode from './MovieMode';
import DrawingDialog from './DrawingDialog';
import { hasVideoLink, videoFileToAsset, initialMedia, hydrateMedia, synchronizeMedia, type DesktopMediaState, type MediaAsset, type MediaCut, type DrawingTarget, type TimelineEdit } from './media-model';
import { exportStoryboardPages, exportStoryboardWorkbook } from './storyboard-export';
import {storyboardImageColumnWidth} from './storyboard-model';
import { prepareMediaImages, prepareMovieFrame, drawMoviePreview } from './movie-render';
import { writeMovieXdts } from './movie-xdts';
import { roundToSix, cutsWithDurations, retimeMedia, insertTimelineImages, moveCutImages, splitMediaAtCut, splitImageClip, reorderCutMedia, spliceTimelineFrame } from './timeline-model';
import { reorderScriptCut } from './script-cut-reorder';
import { remapDialogueRows, replaceScriptCutText, scriptCutText } from './script-cut-text';
import { eventElement } from './dom-context';
import type { MovieSubtitle } from './movie-render';
import {dialogueOverflowRanges,type DialogueTiming} from './dialogue-overflow';
import './desktop-shell.css';
import './web.css';

type Cut = {
  id: string;
  name: string;
  line: number;
  trimRows?: number;
  frames?: number;
  manual?: boolean;
  locked?: boolean;
};
type Section = { start: number; end: number; name: string; frames: number };
type SceneDivider = { id: string; line: number; color: string; text: string };
type StructureView = "scene" | "part" | "both";
type MediaExportUnit = "scene" | "part" | "cut";
type VoicevoxStyle = { id: number; name: string; speaker: string };
type HistorySnapshot = {
  action: string;
  dialogue: string;
  sceneText: string;
  firstCutName: string;
  cuts: Cut[];
  media: DesktopMediaState;
  sceneDividers: SceneDivider[];
  partDividers: SceneDivider[];
  focusSide: "scene" | "action" | "dialogue" | null;
  selectionStart: number;
  selectionEnd: number;
  workspaceScrollTop: number;
  workspaceScrollLeft: number;
};
type ExportKind =
  | "project"
  | "pdf"
  | "xdts"
  | "storyboard"
  | "storyboardSheet"
  | "srt"
  | "voicevox"
  | "wav"
  | "movie"
  | "spreadsheet"
  | "blender"
  | null;
const FPS = 24;
const exportOptions: [NonNullable<ExportKind>, string][] = [
        ['project', '作業データ（SSP JSON）'], ['pdf', '台本（縦書きPDF）'],
        ['storyboard', 'コンテ用画像（ZIP）'], ['storyboardSheet', 'コンテ用スプレッドシート（XLSX / CSV）'],
        ['movie', 'ムービー（MP4 ZIP）'], ['wav', 'VOICEVOX音声（WAV）'],
        ['xdts', 'XDTS＋セリフボールド（ZIP）'], ['srt', 'DaVinci Resolve字幕（SRT）'],
        ['voicevox', 'VOICEVOX台本（CSV）'], ['spreadsheet', 'スプレッドシート（XLSX / CSV）'],
        ['blender', 'Blender向け カメラ情報'],
];
const colors = [
  "#d84f4f",
  "#477fd1",
  "#4d9b59",
  "#c98235",
  "#9657bd",
  "#35999d",
  "#c65a88",
  "#6f6f6f",
];
const sampleA = `○ 廃校・教室／夕方\n\n窓から差す橙色の光。机の上には古いカセットテープ。\n\nミナが扉の前で立ち止まる。`;
const sampleD = `\n\n\n[ミナ]ここに、まだ残ってたんだ。\n\n[レン]再生してみよう。きっと答えが入ってる。`;

function readingFrames(text: string, cps: number) {
  let units = 0,
    fixed = 0;
  const source = text.replace(/^[ \t　]*[［\[][^\]］]+[\]］]/gm, "");
  const blankOnly = source.trim() === "";
  // Empty grid rows are a fixed six frames each. Do not let whitespace in
  // those rows add speech-speed-dependent or punctuation timing on top.
  if (blankOnly) return source.split("\n").length * 6;
  for (const ch of source) {
    if (ch === "\n") fixed += 6;
    else if (
      ch === " " ||
      ch === "　" ||
      ch === "、" ||
      ch === "，" ||
      ch === ","
    )
      fixed += 3;
    else if ("。！？!?…".includes(ch)) fixed += 6;
    else if (
      "「」『』（）()".includes(ch) ||
      "ゃゅょぁぃぅぇぉゎャュョァィゥェォヮ".includes(ch)
    )
      continue;
    else if (/[一-龠々]/.test(ch)) units += 2.2;
    else if (/[A-Za-z0-9]/.test(ch)) units += 0.8;
    else units += 1;
  }
  return Math.max(0, Math.round((units / Math.max(0.1, cps)) * FPS) + fixed);
}
const plus = (f: number) => `${Math.floor(f / FPS)}+${f % FPS}`;
const parseDurationFrames = (value: string) => {
  const normalized = value
    .trim()
    .replace(/[０-９]/g, (digit) =>
      String.fromCharCode(digit.charCodeAt(0) - 0xfee0),
    )
    .replaceAll("＋", "+");
  const match = normalized.match(/^(\d+)(?:\+(\d+))?$/);
  if (!match) return null;
  return match[2] == null
    ? Number(match[1])
    : Number(match[1]) * FPS + Number(match[2]);
};
const runtime = (f: number) => {
  const s = Math.floor(f / FPS);
  return `${Math.floor(s / 60)}分${s % 60}秒${f % FPS}コマ`;
};
const safe = (s: string) =>
  s.replace(/[\\/:*?"<>|]/g, "_").slice(0, 70) || "dialogue";
type SpreadsheetCell = string | number;
type SpreadsheetSheet = {
  name: string;
  rows: SpreadsheetCell[][];
  widths: number[];
  rowHeights?: number[];
};
const xmlEscape = (value: string) =>
  value
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
const spreadsheetColumn = (index: number) => {
  let value = index + 1,
    label = "";
  while (value > 0) {
    value--;
    label = String.fromCharCode(65 + (value % 26)) + label;
    value = Math.floor(value / 26);
  }
  return label;
};
const worksheetXml = (rows: SpreadsheetCell[][], widths: number[], rowHeights?: number[]) => {
  const rowCount = Math.max(1, rows.length),
    columnCount = Math.max(1, rows[0]?.length ?? widths.length),
    lastCell = `${spreadsheetColumn(columnCount - 1)}${rowCount}`,
    columns = widths
      .map(
        (width, index) =>
          `<col min="${index + 1}" max="${index + 1}" width="${width}" customWidth="1"/>`,
      )
      .join(""),
    body = rows
      .map((row, rowIndex) => {
        const cells = row
          .map((value, columnIndex) => {
            const reference = `${spreadsheetColumn(columnIndex)}${rowIndex + 1}`,
              style = rowIndex === 0 ? 1 : 2;
            return typeof value === "number"
              ? `<c r="${reference}" s="${style}"><v>${value}</v></c>`
              : `<c r="${reference}" s="${style}" t="inlineStr"><is><t xml:space="preserve">${xmlEscape(value)}</t></is></c>`;
          })
          .join("");
        const height = rowHeights?.[rowIndex] ?? (rowIndex ? 30 : 24);
        return `<row r="${rowIndex + 1}" ht="${height}" customHeight="1">${cells}</row>`;
      })
      .join("");
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><dimension ref="A1:${lastCell}"/><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><sheetFormatPr defaultRowHeight="18"/><cols>${columns}</cols><sheetData>${body}</sheetData><autoFilter ref="A1:${lastCell}"/><pageMargins left="0.4" right="0.4" top="0.5" bottom="0.5" header="0.2" footer="0.2"/></worksheet>`;
};
const createSpreadsheetWorkbook = async (sheets: SpreadsheetSheet[], fontSize = 10) => {
  const zip = new JSZip(),
    sheetOverrides = sheets
      .map(
        (_, index) =>
          `<Override PartName="/xl/worksheets/sheet${index + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
      )
      .join(""),
    workbookSheets = sheets
      .map(
        (sheet, index) =>
          `<sheet name="${xmlEscape(sheet.name)}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`,
      )
      .join(""),
    workbookRels = sheets
      .map(
        (_, index) =>
          `<Relationship Id="rId${index + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${index + 1}.xml"/>`,
      )
      .join("");
  zip.file(
    "[Content_Types].xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/><Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>${sheetOverrides}</Types>`,
  );
  zip.file(
    "_rels/.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/></Relationships>`,
  );
  zip.file(
    "xl/workbook.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${workbookSheets}</sheets></workbook>`,
  );
  zip.file(
    "xl/_rels/workbook.xml.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${workbookRels}<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`,
  );
  zip.file(
    "xl/styles.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="10"/><name val="Aptos"/></font><font><b/><color rgb="FFFFFFFF"/><sz val="10"/><name val="Aptos"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF173F52"/><bgColor indexed="64"/></patternFill></fill></fills><borders count="2"><border/><border><bottom style="thin"><color rgb="FFD8D4CC"/></bottom></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="3"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf><xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`,
  );
  zip.file(
    "docProps/core.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:creator>Storyboard Script Organizer</dc:creator><dc:title>台本スプレッドシート</dc:title></cp:coreProperties>`,
  );
  zip.file(
    "docProps/app.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>Storyboard Script Organizer</Application></Properties>`,
  );
  sheets.forEach((sheet, index) =>
    zip.file(
      `xl/worksheets/sheet${index + 1}.xml`,
      worksheetXml(sheet.rows, sheet.widths, sheet.rowHeights),
    ),
  );
  if (fontSize !== 10) {
    const styles = await zip.file("xl/styles.xml")!.async("string");
    zip.file("xl/styles.xml", styles.replaceAll('<sz val="10"/>', `<sz val="${fontSize}"/>`));
  }
  return zip.generateAsync({
    type: "blob",
    mimeType:
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  });
};
const csvCell = (value: SpreadsheetCell) =>
  `"${String(value).replaceAll('"', '""')}"`;
const xdtsCut = (name: string) => {
  const m = String(name).match(/^(\d+)(.*)$/);
  return m ? `${m[1].padStart(3, "0")}${m[2]}` : safe(name);
};
const parseDialogue = (line: string) => {
  const m = line.match(/^\s*[［\[]([^\]］]+)[\]］]\s*(.*)$/);
  return m ? { speaker: m[1].trim(), body: m[2].trim() } : null;
};
const download = (
  name: string,
  body: BlobPart,
  type = "text/plain;charset=utf-8",
) => {
  const url = URL.createObjectURL(new Blob([body], { type })),
    a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
};

const BLENDER_ADDON = String.raw`bl_info = {
    "name": "Storyboard Camera Information Importer",
    "author": "Storyboard Script Organizer",
    "version": (1, 1, 0),
    "blender": (3, 6, 0),
    "location": "3D View / Sequencer > Sidebar > Storyboard; File > Import",
    "description": "Add camera collections and timeline camera markers from Storyboard JSON",
    "category": "Import-Export",
}

import bpy
import json
import os
from bpy.props import CollectionProperty, StringProperty
from bpy.types import Operator, Panel, OperatorFileListElement
from bpy_extras.io_utils import ImportHelper

def build_scene(data, source_name):
    name = str(data.get("part_name") or data.get("scene_name") or os.path.splitext(source_name)[0])
    scene = bpy.context.scene
    scene.frame_end = max(scene.frame_end, int(data.get("total_frames", 1)))

    root = bpy.data.collections.get("SSO_" + name) or bpy.data.collections.new("SSO_" + name)
    if root.name not in scene.collection.children: scene.collection.children.link(root)
    part_collections = {}
    for part in data.get("parts", []):
        part_name = str(part.get("name") or "PART")
        collection = bpy.data.collections.get(name + "_" + part_name) or bpy.data.collections.new(name + "_" + part_name)
        if collection.name not in root.children: root.children.link(collection)
        part_collections[part_name] = collection

    for index, cut in enumerate(data.get("cuts", [])):
        cut_name = str(cut.get("cut_number", index + 1))
        part_name = str(cut.get("part") or "PART")
        collection = part_collections.get(part_name, root)
        camera_data = bpy.data.cameras.new(cut_name)
        camera = bpy.data.objects.new(cut_name, camera_data)
        collection.objects.link(camera)
        camera.location = (index * 2.0, 0, 0)
        marker = scene.timeline_markers.new("CUT " + cut_name, frame=int(cut.get("start_frame", 1)))
        marker.camera = camera
    return scene

class SSO_OT_import_camera_json(Operator, ImportHelper):
    bl_idname = "sso.import_camera_json"
    bl_label = "カメラ情報JSONを読み込む"
    bl_options = {"REGISTER", "UNDO"}
    filename_ext = ".json"
    filter_glob: StringProperty(default="*.json", options={"HIDDEN"})
    files: CollectionProperty(type=OperatorFileListElement)
    directory: StringProperty(subtype="DIR_PATH")

    def execute(self, context):
        base_dir = self.directory or os.path.dirname(self.filepath)
        paths = [os.path.join(base_dir, item.name) for item in self.files]
        if not paths:
            paths = [self.filepath]
        for path in paths:
            with open(path, "r", encoding="utf-8") as handle:
                build_scene(json.load(handle), os.path.basename(path))
        self.report({"INFO"}, f"{len(paths)} camera file(s) imported")
        return {"FINISHED"}

class SSO_PT_camera_import(Panel):
    bl_label = "Storyboard Camera"
    bl_space_type = "SEQUENCE_EDITOR"
    bl_region_type = "UI"
    bl_category = "Storyboard"
    def draw(self, context):
        self.layout.operator(SSO_OT_import_camera_json.bl_idname, icon="IMPORT")

class SSO_PT_camera_import_3d(Panel):
    bl_label = "Storyboard Camera"
    bl_space_type = "VIEW_3D"
    bl_region_type = "UI"
    bl_category = "Storyboard"
    def draw(self, context):
        self.layout.operator(SSO_OT_import_camera_json.bl_idname, icon="IMPORT")

def import_menu(self, context):
    self.layout.operator(
        SSO_OT_import_camera_json.bl_idname,
        text="Storyboard Camera Information (.json)",
        icon="IMPORT",
    )

classes = (SSO_OT_import_camera_json, SSO_PT_camera_import, SSO_PT_camera_import_3d)

def register():
    for cls in classes: bpy.utils.register_class(cls)
    bpy.types.TOPBAR_MT_file_import.append(import_menu)

def unregister():
    bpy.types.TOPBAR_MT_file_import.remove(import_menu)
    for cls in reversed(classes): bpy.utils.unregister_class(cls)

if __name__ == "__main__": register()
`;
const saveToChosenLocation = async (
  name: string,
  body: BlobPart,
  type = "text/plain;charset=utf-8",
) => {
  const picker = (
    window as Window & {
      showSaveFilePicker?: (options: {
        suggestedName: string;
        types: { description: string; accept: Record<string, string[]> }[];
      }) => Promise<{
        createWritable: () => Promise<{
          write: (data: Blob) => Promise<void>;
          close: () => Promise<void>;
        }>;
      }>;
    }
  ).showSaveFilePicker;
  if (!picker) {
    download(name, body, type);
    return;
  }
  try {
    const handle = await picker.call(window, {
        suggestedName: name,
        types: [
          {
            description: "Storyboard Script Organizer 作業データ",
            accept: { "application/json": [".json"] },
          },
        ],
      }),
      writable = await handle.createWritable();
    await writable.write(new Blob([body], { type }));
    await writable.close();
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") return;
    download(name, body, type);
  }
};
const boxLines = (
  ctx: CanvasRenderingContext2D,
  text: string,
  width: number,
) => {
  const out: string[] = [];
  for (const paragraph of text.split("\n")) {
    let line = "";
    for (const ch of paragraph) {
      if (ctx.measureText(line + ch).width > width && line) {
        out.push(line);
        line = ch;
      } else line += ch;
    }
    if (line) out.push(line);
    else if (paragraph === "") out.push("");
  }
  return out;
};
const drawBoxText = (
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  width: number,
  height: number,
  maxFont: number,
  color: string,
) => {
  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, width, height);
  ctx.clip();
  let size = maxFont,
    lines: string[] = [],
    lineHeight = 0;
  while (size >= 11) {
    ctx.font = `${size}px "Yu Gothic UI",sans-serif`;
    lineHeight = Math.ceil(size * 1.55);
    lines = boxLines(ctx, text, width);
    if (lines.length * lineHeight <= height) break;
    size--;
  }
  ctx.fillStyle = color;
  ctx.textAlign = "left";
  ctx.textBaseline = "top";
  ctx.font = `${size}px "Yu Gothic UI",sans-serif`;
  lines
    .slice(0, Math.floor(height / lineHeight))
    .forEach((line, i) => ctx.fillText(line, x, y + i * lineHeight));
  ctx.restore();
};
const drawVertical = (
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  width: number,
  height: number,
  maxFont: number,
  color: string,
) => {
  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, width, height);
  ctx.clip();
  let size = maxFont,
    step = 0,
    perCol = 0,
    cols: string[] = [];
  while (size >= 11) {
    step = Math.ceil(size * 1.22);
    perCol = Math.max(1, Math.floor(height / step));
    cols = [];
    for (const p of text.split("\n")) {
      for (let i = 0; i < p.length; i += perCol)
        cols.push(p.slice(i, i + perCol));
      cols.push("");
    }
    if (cols.length * step <= width) break;
    size--;
  }
  ctx.font = `${size}px "Yu Gothic UI",sans-serif`;
  ctx.fillStyle = color;
  ctx.textAlign = "center";
  ctx.textBaseline = "top";
  let cx = x + width - step / 2;
  for (const col of cols) {
    if (cx < x) break;
    for (let i = 0; i < col.length; i++) ctx.fillText(col[i], cx, y + i * step);
    cx -= step;
  }
  ctx.restore();
};

export default function Home() {
  const [media, setMedia] = useState<DesktopMediaState>(initialMedia);
  const [workspaceLocked, setWorkspaceLocked] = useState(false);
  const [drawingTarget, setDrawingTarget] = useState<DrawingTarget | null>(null);
  const measuredDialogueRef = useRef<{signature:string;subtitleSections:MovieSubtitle[][]}|null>(null);
  const timingSignatureRef = useRef('');
  const [measuredDialogueTiming,setMeasuredDialogueTiming]=useState<{signature:string;timings:DialogueTiming[]}|null>(null);
  const [dialogueScroll,setDialogueScroll]=useState({top:0,left:0});
  const mediaRef = useRef(media);
  mediaRef.current = media;
  const mediaHistoryRef = useRef<DesktopMediaState[]>([]);
  const mediaHistoryIndex = useRef(-1);
  const updateMedia = (update: DesktopMediaState | ((current: DesktopMediaState) => DesktopMediaState)) => {
    const previous = mediaRef.current;
    const next = typeof update === 'function' ? update(previous) : update;
    mediaRef.current=next; setMedia(next);
  };
  const [action, setAction] = useState(sampleA),
    [dialogue, setDialogue] = useState(sampleD),
    [sceneText, setSceneText] = useState(""),
    [sceneDividers, setSceneDividers] = useState<SceneDivider[]>([]),
    [partDividers, setPartDividers] = useState<SceneDivider[]>([]),
    [structureView, setStructureView] = useState<StructureView>("both"),
    [cps, setCps] = useState(8),
    [autoNormalize, setAutoNormalize] = useState(true),
    [mediaExportUnit, setMediaExportUnit] = useState<MediaExportUnit>("cut"),
    [blenderExportUnit, setBlenderExportUnit] = useState<"part" | "scene">(
      "part",
    ),
    [mode, setMode] = useState<"frames" | "frameCount" | "seconds">("frames"),
    [firstCutName, setFirstCutName] = useState("1"),
    [cuts, setCuts] = useState<Cut[]>([
      { id: "cut-1", name: "2", line: 5, trimRows: 0 },
    ]),
    [fontSize, setFontSize] = useState(16),
    [busy, setBusy] = useState(""),
    [fileDragActive, setFileDragActive] = useState(false),
    [dragId, setDragId] = useState<string | null>(null),
    [resizeId, setResizeId] = useState<string | null>(null),
    [exportKind, setExportKind] = useState<ExportKind>(null),
    [exportName, setExportName] = useState("storyboard"),
    [movieIncludeAudio, setMovieIncludeAudio] = useState(true),
    [moviePreviewAudio, setMoviePreviewAudio] = useState(false),
    [movieShowCutNumber, setMovieShowCutNumber] = useState(true),
    [movieShowTimecode, setMovieShowTimecode] = useState(true),
    [movieShowDialogueBoard,setMovieShowDialogueBoard]=useState(true),
    [movieShowSubtitles,setMovieShowSubtitles]=useState(true),
    [includeAction, setIncludeAction] = useState(true),
    [gridCount, setGridCount] = useState(6),
    [storyBlockWidth, setStoryBlockWidth] = useState(420),
    [storyBlockHeight, setStoryBlockHeight] = useState(420),
    [storyFontSize, setStoryFontSize] = useState(30),
    [storyShowCut, setStoryShowCut] = useState(true),
    [storyShowDuration, setStoryShowDuration] = useState(true),
    [split, setSplit] = useState(50),
    [speakerColors, setSpeakerColors] = useState<Record<string, string>>({}),
    [importSettingsOpen, setImportSettingsOpen] = useState(false),
    [dialoguePatterns, setDialoguePatterns] = useState(["A「B」", "A『B』"]),
    [patternDraft, setPatternDraft] = useState(""),
    [breakComma, setBreakComma] = useState(false),
    [breakPeriod, setBreakPeriod] = useState(false),
    [breakMarks, setBreakMarks] = useState(false),
    [breakEllipsis, setBreakEllipsis] = useState(false),
    [selectedCutIds, setSelectedCutIds] = useState<Set<string>>(new Set()),
    [editingDurationId, setEditingDurationId] = useState<string | null>(null),
    [durationDraft, setDurationDraft] = useState(""),
    [editingCutNameId, setEditingCutNameId] = useState<string | null>(null),
    [cutNameDraft, setCutNameDraft] = useState(""),
    [sceneDragId, setSceneDragId] = useState<string | null>(null),
    [partDragId, setPartDragId] = useState<string | null>(null),
    [sceneWidth, setSceneWidth] = useState(140),
    [sceneWidthDragging, setSceneWidthDragging] = useState(false),
    [splitDragging, setSplitDragging] = useState(false),
    [speaking, setSpeaking] = useState(false),
    [playbackFrame, setPlaybackFrame] = useState(0),
    [playbackCursor, setPlaybackCursor] = useState(0),
    [playbackOpen, setPlaybackOpen] = useState(false),
    [voicevoxHelpOpen, setVoicevoxHelpOpen] = useState(false),
    [playbackRate, setPlaybackRate] = useState(1),
    [syncPlaybackRate, setSyncPlaybackRate] = useState(true),
    [speakerPitch, setSpeakerPitch] = useState<Record<string, number>>({}),
    [playbackEngine, setPlaybackEngine] = useState<"browser" | "voicevox">(
      "browser",
    ),
    [voicevoxUrl, setVoicevoxUrl] = useState("http://127.0.0.1:50021"),
    [voicevoxStatus, setVoicevoxStatus] = useState("未接続"),
    [voicevoxStyles, setVoicevoxStyles] = useState<VoicevoxStyle[]>([]),
    [voicevoxSpeakerStyles, setVoicevoxSpeakerStyles] = useState<
      Record<string, number>
    >({}),
    [spreadsheetFormat, setSpreadsheetFormat] = useState<"xlsx" | "csv">(
      "xlsx",
    );
  const fileRef = useRef<HTMLInputElement>(null),
    cutLayerRef = useRef<HTMLDivElement>(null),
    workspaceRef = useRef<HTMLElement>(null),
    actionRef = useRef<HTMLTextAreaElement>(null),
    dialogueRef = useRef<HTMLTextAreaElement>(null),
    sceneRef = useRef<HTMLTextAreaElement>(null),
    structurePanelsRef = useRef<HTMLDivElement>(null),
    scenePanelRef = useRef<HTMLDivElement>(null),
    partPanelRef = useRef<HTMLDivElement>(null),
    dialogueEnterRef = useRef<{
      speaker: string;
      inherit: boolean;
    } | null>(null),
    pendingSelectionRef = useRef<{
      side: "scene" | "action" | "dialogue";
      position: number;
      end?: number;
      scrollTop: number;
      scrollLeft: number;
      workspaceScrollTop: number;
      workspaceScrollLeft: number;
    } | null>(null),
    playbackRunRef = useRef(0),
    playbackFrameRef = useRef(0),
    playbackClockRef = useRef<{
      startedAt: number;
      anchor: number;
      animation: number;
    } | null>(null),
    playbackSelectionRef = useRef<{ start: number; end: number } | null>(null),
    voicevoxAudioRef = useRef<HTMLAudioElement | null>(null),
    voicevoxObjectUrlRef = useRef<string | null>(null),
    historyRef = useRef<HistorySnapshot[]>([]),
    historyIndexRef = useRef(-1),
    historyGroupRef = useRef<{ kind: "text" | "cuts"; at: number } | null>(
      null,
    ),
    dragAnchorLine = useRef(0),
    dragPointerAnchor = useRef({ y: 0, scrollTop: 0 }),
    dragStartLines = useRef<Map<string, number>>(new Map());
  useLayoutEffect(() => {
    const pending = pendingSelectionRef.current;
    if (!pending) return;
    const target =
      pending.side === "scene"
        ? sceneRef.current
        : pending.side === "action"
          ? actionRef.current
          : dialogueRef.current;
    if (!target) return;
    const position = Math.min(target.value.length, pending.position);
    target.focus({ preventScroll: true });
    target.setSelectionRange(
      position,
      Math.min(target.value.length, pending.end ?? position),
    );
    target.scrollTop = pending.scrollTop;
    target.scrollLeft = pending.scrollLeft;
    if (workspaceRef.current) {
      workspaceRef.current.scrollTop = pending.workspaceScrollTop;
      workspaceRef.current.scrollLeft = pending.workspaceScrollLeft;
    }
    pendingSelectionRef.current = null;
  }, [action, dialogue, sceneText]);
  useEffect(
    () => () => {
      const clock = playbackClockRef.current;
      if (clock) cancelAnimationFrame(clock.animation);
    },
    [],
  );
  useEffect(() => {
    const active = document.activeElement,
      focusSide =
        active === sceneRef.current
          ? "scene"
          : active === actionRef.current
          ? "action"
          : active === dialogueRef.current
            ? "dialogue"
            : null,
      focusTarget =
        focusSide === "scene"
          ? sceneRef.current
          : focusSide === "action"
          ? actionRef.current
          : focusSide === "dialogue"
            ? dialogueRef.current
            : null,
      snapshot: HistorySnapshot = {
        action,
        dialogue,
        sceneText,
        firstCutName,
        cuts: cuts.map((cut) => ({ ...cut })),
        media,
        sceneDividers: sceneDividers.map((divider) => ({ ...divider })),
        partDividers: partDividers.map((divider) => ({ ...divider })),
        focusSide,
        selectionStart: focusTarget?.selectionStart ?? 0,
        selectionEnd: focusTarget?.selectionEnd ?? 0,
        workspaceScrollTop: workspaceRef.current?.scrollTop ?? 0,
        workspaceScrollLeft: workspaceRef.current?.scrollLeft ?? 0,
      },
      history = historyRef.current,
      current = history[historyIndexRef.current];
    if (
      current &&
      current.action === action &&
      current.dialogue === dialogue &&
      current.sceneText === sceneText &&
      current.firstCutName === firstCutName &&
      ['assets','panels','columns','layers','clips','cutDurations','dialogueStarts','dialogueDurations','cutImageStarts','subtitlePosition','dialogueBoardPosition','dialogueBoardPositions','cutCameras','layerCameras','firstCutTrimRows'].every(key=>current.media?.[key as keyof DesktopMediaState] === media[key as keyof DesktopMediaState]) &&
      JSON.stringify(current.cuts) === JSON.stringify(cuts) &&
      JSON.stringify(current.sceneDividers) === JSON.stringify(sceneDividers) &&
      JSON.stringify(current.partDividers) === JSON.stringify(partDividers)
    )
      return;
    const kind: "text" | "cuts" =
        current &&
        (current.action !== action ||
          current.dialogue !== dialogue ||
          current.sceneText !== sceneText)
          ? "text"
          : "cuts",
      now = performance.now(),
      group = historyGroupRef.current,
      canGroup =
        historyIndexRef.current === history.length - 1 &&
        group?.kind === kind &&
        now - group.at < 350;
    if (canGroup && history.length > 1) {
      history[historyIndexRef.current] = snapshot;
    } else {
      const next = history.slice(0, historyIndexRef.current + 1);
      next.push(snapshot);
      if (next.length > 200) next.shift();
      historyRef.current = next;
      historyIndexRef.current = next.length - 1;
    }
    historyGroupRef.current = { kind, at: now };
  }, [action, dialogue, sceneText, firstCutName, cuts, sceneDividers, partDividers, media.assets, media.panels, media.columns, media.layers, media.clips, media.cutDurations, media.dialogueStarts, media.dialogueDurations, media.cutImageStarts, media.subtitlePosition, media.dialogueBoardPosition, media.dialogueBoardPositions, media.cutCameras, media.layerCameras, media.firstCutTrimRows]);
  const lines = Math.max(
      action.split("\n").length,
      dialogue.split("\n").length,
      1,
    ),
    sceneLines = Math.max(
      sceneText.split("\n").length,
      ...sceneDividers.map((divider) => divider.line + 2),
      1,
    ),
    partLines = Math.max(
      ...partDividers.map((divider) => divider.line + 2),
      1,
    ),
    sceneDisplayLines = Math.max(
      sceneLines,
      partLines,
      lines,
      Math.ceil(560 / (fontSize * 1.55)),
    ),
    actionLines = action.split("\n"),
    dialogueLines = dialogue.split("\n");
  const sortedCuts = useMemo(
    () => [...cuts].sort((a, b) => a.line - b.line),
    [cuts],
  );
  const sections = useMemo<Section[]>(() => {
    const marks = [0, ...sortedCuts.map((c) => c.line), lines],
      isTrimmed = (row: number) =>
        row < (media.firstCutTrimRows??0) || sortedCuts.some(
          (c) => row >= c.line && row < c.line + (c.trimRows ?? 0),
        ),
      // Calculate each automatic cut from cumulative script timing. This
      // keeps the newline at a cut boundary (six frames) and also prevents
      // per-cut rounding from changing the total when a divider is added.
      cumulativeFrames = new Map(
        marks.map((mark) => {
          const text = dialogueLines
            .slice(0, mark)
            .filter((_, row) => !isTrimmed(row))
            .join("\n");
          return [mark, text === "" && mark === 0 ? 0 : readingFrames(text, cps)];
        }),
      );
    return marks.slice(0, -1).map((start, i) => {
      const cut = i ? sortedCuts[i - 1] : undefined,
        endCut = sortedCuts[i],
        end = marks[i + 1],
        auto = Math.max(
          0,
          (cumulativeFrames.get(end) ?? 0) -
            (cumulativeFrames.get(start) ?? 0),
        );
      return {
        start,
        end,
        name: i ? (cut?.name ?? String(i + 1)) : firstCutName,
        frames: media.cutDurations[i ? sortedCuts[i-1].id : 'first'] ?? (endCut?.manual && endCut.frames != null ? endCut.frames : auto),
      };
    });
  }, [sortedCuts, lines, dialogue, cps, firstCutName, media.cutDurations, media.firstCutTrimRows]);
  const movieDialogueBold=movieShowDialogueBoard||movieShowSubtitles;
  const total = sections.reduce((n, s) => n + s.frames, 0);
  const mediaCuts = useMemo<MediaCut[]>(() => {
    let globalStart = 0;
    return sections.map((section, index) => {
      const result = { ...section, id: index ? sortedCuts[index-1].id : 'first', globalStart,
        action: action.split('\n').slice(section.start,section.end).join('\n').trim(), dialogue: dialogue.split('\n').slice(section.start,section.end).join('\n').trim() };
      globalStart += section.frames; return result;
    });
  }, [sections, sortedCuts, action, dialogue]);
  const storyboardTextByCut=useMemo(()=>Object.fromEntries(mediaCuts.map(cut=>[cut.id,scriptCutText({action,dialogue},cut)])),[mediaCuts,action,dialogue]);
  const timingSignature=JSON.stringify({cuts:mediaCuts.map(c=>[c.id,c.start,c.end,c.frames]),dialogue,cps,starts:media.dialogueStarts,durations:media.dialogueDurations,voicevoxUrl,voicevoxSpeakerStyles,playbackRate,syncPlaybackRate});
  timingSignatureRef.current=timingSignature;
  const previousMediaCuts = useRef<MediaCut[] | null>(null);
  const skipNextRetime = useRef(false);
  const boundaryRetimeBase = useRef<{id:string;cuts:MediaCut[];media:DesktopMediaState}|null>(null);
  useEffect(() => {
    const previous=previousMediaCuts.current;
    if(previous&&!skipNextRetime.current&&previous.map(c=>c.id).join('|')!==mediaCuts.map(c=>c.id).join('|')) {
      // A divider added/removed in the scenario partitions/merges the existing time.
      const durations:Record<string,number>={};
      const frameAtRow=(row:number)=>Math.round(previous.reduce((sum,old)=>sum+old.frames*Math.max(0,Math.min(old.end,row)-old.start)/Math.max(1,old.end-old.start),0));
      for(const cut of mediaCuts)durations[cut.id]=Math.max(0,frameAtRow(cut.end)-frameAtRow(cut.start));
      const adjusted=cutsWithDurations(mediaCuts,durations);
      previousMediaCuts.current=adjusted;
      setMedia(current=>{const next=synchronizeMedia({...current,cutDurations:durations},adjusted);mediaRef.current=next;return next;});
      return;
    }
    previousMediaCuts.current=mediaCuts;
    setMedia(current=>{
      const changed=previous && previous.length===mediaCuts.length && previous.every((cut,i)=>cut.id===mediaCuts[i].id) && previous.some((cut,i)=>cut.frames!==mediaCuts[i].frames);
      const timed=changed&&!skipNextRetime.current?retimeMedia(current,previous!,mediaCuts):current;
      skipNextRetime.current=false;
      const next=synchronizeMedia(timed,mediaCuts); mediaRef.current=next; return next;
    });
  }, [mediaCuts, media.panels, media.assets, media.layers]);
  useEffect(() => { setFileDragActive(false); if (speaking) toggleSpeech(); }, [media.mode]);
  const formatDisplayedDuration = (frames: number) =>
    mode === "frames"
      ? plus(frames)
      : mode === "frameCount"
        ? `${frames}コマ`
        : `${(frames / FPS).toFixed(2)}秒`;
  const sceneDuration = (start: number, end: number) =>
    Math.round(
      sections.reduce((sum, section) => {
        const overlap = Math.max(
          0,
          Math.min(end, section.end) - Math.max(start, section.start),
        );
        if (!overlap) return sum;
        const sectionRows = Math.max(1, section.end - section.start);
        return sum + section.frames * (overlap / sectionRows);
      }, 0),
    );
  const setPlaybackFrameValue = (frames: number) => {
    const next = Math.max(0, Math.min(total, Math.floor(frames)));
    playbackFrameRef.current = next;
    setPlaybackFrame(next);
  };
  const stopPlaybackClock = () => {
    const clock = playbackClockRef.current;
    if (!clock) return;
    cancelAnimationFrame(clock.animation);
    setPlaybackFrameValue(
      clock.anchor + ((performance.now() - clock.startedAt) / 1000) * FPS,
    );
    playbackClockRef.current = null;
  };
  const movePlaybackCursor = (position: number) => {
    const target = dialogueRef.current,
      next = Math.max(0, Math.min(dialogue.length, Math.floor(position)));
    setPlaybackCursor(next);
    if (!target) return;
    target.focus({ preventScroll: true });
    target.setSelectionRange(next, next);
  };
  const startPlaybackClock = (cursorRange?: {
    start: number;
    end: number;
    durationSeconds: number;
  }) => {
    stopPlaybackClock();
    const clock = {
      startedAt: performance.now(),
      anchor: playbackFrameRef.current,
      animation: 0,
    };
    const tick = () => {
      if (playbackClockRef.current !== clock) return;
      setPlaybackFrameValue(
        clock.anchor + ((performance.now() - clock.startedAt) / 1000) * FPS,
      );
      if (cursorRange) {
        const progress = Math.min(
          1,
          (performance.now() - clock.startedAt) /
            Math.max(1, cursorRange.durationSeconds * 1000),
        );
        movePlaybackCursor(
          cursorRange.start +
            Math.floor((cursorRange.end - cursorRange.start) * progress),
        );
      }
      clock.animation = requestAnimationFrame(tick);
    };
    playbackClockRef.current = clock;
    clock.animation = requestAnimationFrame(tick);
  };
  const timelineFrameAtOffset = (position: number) => {
    const safePosition = Math.max(0, Math.min(dialogue.length, position)),
      before = dialogue.slice(0, safePosition),
      row = before.split("\n").length - 1,
      column = before.length - (before.lastIndexOf("\n") + 1),
      foundSectionIndex = sections.findIndex(
        (section) => row >= section.start && row < section.end,
      ),
      sectionIndex =
        foundSectionIndex < 0
          ? Math.max(0, sections.length - 1)
          : foundSectionIndex,
      section = sections[sectionIndex],
      elapsed = sections
        .slice(0, sectionIndex)
        .reduce((sum, item) => sum + item.frames, 0),
      isTrimmed = (line: number) =>
        line < (media.firstCutTrimRows??0) || sortedCuts.some(
          (cut) => line >= cut.line && line < cut.line + (cut.trimRows ?? 0),
        ),
      localLines: string[] = [];
    if (!section) return 0;
    for (let line = section.start; line <= row; line++) {
      if (isTrimmed(line)) continue;
      localLines.push(
        line === row
          ? (dialogueLines[line] ?? "").slice(0, column)
          : (dialogueLines[line] ?? ""),
      );
    }
    const localText = localLines.join("\n"),
      localFrames =
        localText.trim() === ""
          ? (localText.match(/\n/g)?.length ?? 0) * 6
          : readingFrames(localText, cps);
    return elapsed + Math.min(section.frames, localFrames);
  };
  const timecode = (frames: number) => {
    const safeFrames = Math.max(0, Math.floor(frames)),
      seconds = Math.floor(safeFrames / FPS),
      pad = (value: number) => String(value).padStart(2, "0");
    return `${pad(Math.floor(seconds / 3600))}:${pad(Math.floor(seconds / 60) % 60)}:${pad(seconds % 60)}:${pad(safeFrames % FPS)}`;
  };
  const playbackCursorRow = dialogue.slice(0, playbackCursor).split("\n").length - 1;
  let playbackSection =
      sections.find(
        (section) =>
          playbackCursorRow >= section.start && playbackCursorRow < section.end,
      ) ?? sections.at(-1) ?? sections[0],
    playbackSectionStart = 0,
    elapsedSectionFrames = 0;
  for (let index = 0; index < sections.length; index++) {
    const section = sections[index];
    if (section === playbackSection) {
      playbackSection = section;
      playbackSectionStart = elapsedSectionFrames;
      break;
    }
    elapsedSectionFrames += section.frames;
  }
  const playbackCutFrame = Math.max(
    0,
    Math.min(playbackSection?.frames ?? 0, playbackFrame - playbackSectionStart),
  );
  const structureTextAt = (dividers: SceneDivider[], line: number) => {
    const divider = [...dividers]
      .reverse()
      .find((item) => item.line <= line);
    return divider?.text.trim() ?? "";
  };
  const mediaExportGroups = (unit: MediaExportUnit) => {
    if (unit === "cut")
      return sections.map((section, index) => ({
        name: xdtsCut(section.name),
        indexes: [index],
      }));
    // The user-facing names are intentionally swapped: internal partDividers
    // are displayed as scenes, and internal sceneDividers as parts.
    const dividers = [...(unit === "scene" ? partDividers : sceneDividers)].sort(
        (a, b) => a.line - b.line,
      ),
      starts = dividers.length && dividers[0].line === 0
        ? dividers
        : [{ id: "media-start", line: 0, color: "", text: "" }, ...dividers];
    return starts
      .map((divider, groupIndex) => {
        const end = starts[groupIndex + 1]?.line ?? lines,
          indexes = sections
            .map((section, index) => ({ section, index }))
            .filter(({ section }) => section.start >= divider.line && section.start < end)
            .map(({ index }) => index),
          label = unit === "scene" ? "シーン" : "パート",
          number = String(groupIndex + 1).padStart(3, "0"),
          title = safe(divider.text.trim());
        return {
          name: `${label}${number}${title ? `_${title}` : ""}`,
          indexes,
        };
      })
      .filter((group) => group.indexes.length);
  };
  const spreadsheetSheets = (): SpreadsheetSheet[] => {
    const cutRows: SpreadsheetCell[][] = [
      ["シーン", "パート", "Cut", "画像用空欄", "ト書き", "セリフ", "尺", "備考"],
      ...sections.map((section) => [
        structureTextAt(partDividers, section.start),
        structureTextAt(sceneDividers, section.start),
        section.name,
        "",
        actionLines.slice(section.start, section.end).join("\n").trim(),
        dialogueLines.slice(section.start, section.end).join("\n").trim(),
        plus(section.frames),
        "",
      ]),
    ];
    const dialogueData: SpreadsheetCell[][] = [];
    sections.forEach((section) => {
      dialogueLines.slice(section.start, section.end).forEach((line) => {
        const parsed = parseDialogue(line);
        if (!parsed || !parsed.body) return;
        dialogueData.push([
          parsed.speaker,
          section.name,
          structureTextAt(partDividers, section.start),
          structureTextAt(sceneDividers, section.start),
          parsed.body,
          plus(readingFrames(parsed.body, cps)),
        ]);
      });
    });
    dialogueData.sort((a, b) =>
      String(a[0]).localeCompare(String(b[0]), "ja"),
    );
    const dialogueRows: SpreadsheetCell[][] = [
      ["キャラクター", "Cut", "シーン", "パート", "セリフ", "尺"],
      ...dialogueData,
    ];
    const sceneRows: SpreadsheetCell[][] = [
      ["シーン", "パート", "開始Cut", "終了Cut", "カット数", "尺"],
    ];
    partDividers.forEach((divider, index) => {
      const end = partDividers[index + 1]?.line ?? lines,
        included = sections.filter(
          (section) => section.start < end && section.end > divider.line,
        );
      sceneRows.push([
        divider.text.trim(),
        structureTextAt(sceneDividers, divider.line),
        included[0]?.name ?? "",
        included.at(-1)?.name ?? "",
        included.length,
        plus(sceneDuration(divider.line, end)),
      ]);
    });
    return [
      {
        name: "カット一覧",
        rows: cutRows,
        widths: [20, 20, 10, 16, 42, 42, 12, 24],
      },
      {
        name: "キャラクター別セリフ",
        rows: dialogueRows,
        widths: [18, 10, 20, 20, 52, 12],
      },
      {
        name: "シーン別集計",
        rows: sceneRows,
        widths: [28, 22, 12, 12, 12, 12],
      },
    ];
  };
  const exportSpreadsheet = async (name: string) => {
    const sheets = spreadsheetSheets();
    if (spreadsheetFormat === "csv") {
      const csv = sheets[0].rows.map((row) => row.map(csvCell).join(",")).join("\r\n");
      download(`${name}.csv`, `\ufeff${csv}`, "text/csv;charset=utf-8");
      return;
    }
    download(
      `${name}.xlsx`,
      await createSpreadsheetWorkbook(sheets),
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    );
  };
  const storyboardDialogue = (start: number, end: number) => {
    let previousSpeaker = "";
    return dialogueLines.slice(start, end).map((line) => {
      const parsed = parseDialogue(line);
      if (!parsed) return line;
      const prefix = parsed.speaker === previousSpeaker ? "" : `[${parsed.speaker}]\n`;
      previousSpeaker = parsed.speaker;
      return `${prefix}${parsed.body}`;
    }).join("\n").trim();
  };
  const exportStoryboardSheet = async (name: string) => {
    setBusy('コンテ表を作成中…');
    try {
      if (spreadsheetFormat === 'xlsx') {
        download(name+'_storyboard.xlsx', await exportStoryboardWorkbook({cuts:mediaCuts,media,name,rowsPerPage:gridCount,fontSize:storyFontSize,showCut:storyShowCut,showDuration:storyShowDuration,includeAction,blockWidth:storyBlockWidth,blockHeight:storyBlockHeight}), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      } else {
        const labels={cut:'カットNO',image:'画像',action:'ト書き',dialogue:'セリフ',duration:'尺'};
        const columns=media.columns.filter(column=>(column!=='cut'||storyShowCut)&&(column!=='duration'||storyShowDuration)&&(column!=='action'||includeAction));
        const rows=[columns.map(column=>labels[column]),...media.panels.map(panel=>{
          const cut=mediaCuts.find(item=>item.id===panel.cutId);
          return columns.map(column=>!cut ? (column==='image'?'│':'') : column==='cut'?cut.name:column==='duration'?plus(cut.frames):column==='image'?panel.assetIds.map(id=>media.assets.find(asset=>asset.id===id)?.name??'').join(' / '):cut[column]);
        })];
        download(name+'_storyboard.csv','\ufeff'+rows.map(row=>row.map(csvCell).join(',')).join('\r\n'),'text/csv;charset=utf-8');
      }
    } finally {setBusy('');}
  };
  const exportBlenderCameraInfo = async (name: string) => {
    const outerDividers =
        blenderExportUnit === "part" ? sceneDividers : partDividers,
      innerDividers =
        blenderExportUnit === "part" ? partDividers : sceneDividers,
      outerLabel = blenderExportUnit === "part" ? "Part" : "Scene",
      innerLabel = blenderExportUnit === "part" ? "SCENE" : "PART",
      sortedScenes = [...outerDividers].sort((a, b) => a.line - b.line),
      sceneStarts =
        sortedScenes.length && sortedScenes[0].line === 0
          ? sortedScenes
          : [
              {
                id: "blender-scene-start",
                line: 0,
                text: `${outerLabel} 1`,
                color: "#808080",
              },
              ...sortedScenes,
            ],
      zip = new JSZip();
    sceneStarts.forEach((sceneDivider, sceneIndex) => {
      const sceneEnd = sceneStarts[sceneIndex + 1]?.line ?? lines,
        sceneSections = sections.filter(
          (section) =>
            section.start >= sceneDivider.line && section.start < sceneEnd,
        ),
        usableSections = sceneSections.length
          ? sceneSections
          : sections.filter(
              (section) =>
                section.start < sceneEnd && section.end > sceneDivider.line,
            );
      let sceneFrame = 1;
      const cuts = usableSections.map((section) => {
        const part = structureTextAt(innerDividers, section.start) || innerLabel,
          startFrame = sceneFrame,
          dialogueItems: {
            speaker: string;
            body: string;
            color: string;
            start_frame: number;
            end_frame: number;
          }[] = [];
        let localFrame = 0;
        dialogueLines
          .slice(section.start, section.end)
          .forEach((line, index, sectionLines) => {
            const parsed = parseDialogue(line);
            if (parsed?.body) {
              const duration = Math.max(1, readingFrames(parsed.body, cps));
              dialogueItems.push({
                speaker: parsed.speaker,
                body: parsed.body,
                color:
                  speakerColors[parsed.speaker] ??
                  colors[Math.max(0, speakers.indexOf(parsed.speaker)) % colors.length],
                start_frame: startFrame + localFrame,
                end_frame: Math.min(
                  startFrame + section.frames,
                  startFrame + localFrame + duration,
                ),
              });
              localFrame += duration;
            }
            if (index < sectionLines.length - 1) localFrame += 6;
          });
        const cut = {
          cut_number: section.name,
          part,
          duration_frames: section.frames,
          duration_timecode: timecode(section.frames),
          start_frame: startFrame,
          end_frame: startFrame + Math.max(1, section.frames) - 1,
          dialogue: dialogueItems,
        };
        sceneFrame += section.frames;
        return cut;
      });
      const partNames = [...new Set(cuts.map((cut) => cut.part))],
        payload = {
          format: "storyboard-camera-info",
          version: 2,
          export_unit: blenderExportUnit,
          fps: FPS,
          resolution: { width: 1920, height: 1080 },
          scene_number: sceneIndex + 1,
          scene_name:
            sceneDivider.text.trim() || `${outerLabel} ${String(sceneIndex + 1).padStart(3, "0")}`,
          part_number: sceneIndex + 1,
          part_name:
            sceneDivider.text.trim() || `${outerLabel} ${String(sceneIndex + 1).padStart(3, "0")}`,
          total_frames: cuts.reduce(
            (sum, cut) => sum + cut.duration_frames,
            0,
          ),
          parts: partNames.map((partName) => ({
            name: partName,
            cut_numbers: cuts
              .filter((cut) => cut.part === partName)
              .map((cut) => cut.cut_number),
          })),
          cuts,
        };
      zip.file(
        `${String(sceneIndex + 1).padStart(3, "0")}.json`,
        JSON.stringify(payload, null, 2),
      );
    });
    download(
      `${name}_blender_camera_json.zip`,
      await zip.generateAsync({ type: "blob" }),
      "application/zip",
    );
  };
  const downloadBlenderAddon = () =>
    download(
      "storyboard_camera_importer.py",
      BLENDER_ADDON,
      "text/x-python;charset=utf-8",
    );
  const speakers = useMemo(() => {
    const list: string[] = [];
    dialogueLines.forEach((l) => {
      const p = parseDialogue(l);
      if (p && !list.includes(p.speaker)) list.push(p.speaker);
    });
    return list;
  }, [dialogue]);

  const sync = (
    side: "action" | "dialogue",
    value: string,
    caret: number | null,
  ) => {
    const oldValue = side === "action" ? action : dialogue,
      oldLines = oldValue.split("\n"),
      own = value.split("\n"),
      delta = own.length - oldLines.length;
    let changed = 0;
    while (
      changed < Math.min(oldLines.length, own.length) &&
      oldLines[changed] === own[changed]
    )
      changed++;
    let caretShift = 0;
    if (side === "dialogue" && delta > 0 && caret != null)
      changed = Math.max(0, value.slice(0, caret).split("\n").length - 1 - delta);
    if (side === "dialogue" && delta > 0) {
      const enter = dialogueEnterRef.current,
        targetRow = value.slice(0, caret ?? 0).split("\n").length - 1;
      if (
        enter?.inherit &&
        enter.speaker &&
        own[targetRow]?.trim() &&
        !parseDialogue(own[targetRow])
      ) {
        const tag = `[${enter.speaker}]`;
        own[targetRow] = tag + own[targetRow].trimStart();
        caretShift = tag.length;
      }
      dialogueEnterRef.current = null;
    }
    if(side==='dialogue'&&delta!==0) {
      let suffix=0;while(suffix<oldLines.length-changed&&suffix<own.length-changed&&oldLines[oldLines.length-1-suffix]===own[own.length-1-suffix])suffix++;
      const remapRow = (row: number) => {
        if (row < changed) return row;
        if (row >= oldLines.length - suffix) return row + delta;
        if (row === changed && own[row]?.trim() && oldLines[row]?.trim()) return row;
      };
      updateMedia(current => ({
        ...current,
        dialogueStarts: remapDialogueRows(current.dialogueStarts, remapRow),
        dialogueDurations: remapDialogueRows(current.dialogueDurations, remapRow),
        dialogueBoardPositions: remapDialogueRows(current.dialogueBoardPositions, remapRow),
      }));
    }
    if (side === "dialogue" && delta !== 0)
      setCuts((current) => {
        const shifted = current.map((cut) =>
            cut.line > changed
              ? {
                  ...cut,
                  line: Math.max(1, changed, cut.line + delta),
                }
              : cut,
          ),
          byLine = new Map<number, Cut>();
        for (const cut of shifted) {
          const existing = byLine.get(cut.line);
          byLine.set(
            cut.line,
            existing
              ? {
                  ...existing,
                  trimRows: Math.max(existing.trimRows ?? 0, cut.trimRows ?? 0),
                }
              : cut,
          );
        }
        return [...byLine.values()].sort((a, b) => a.line - b.line);
      });
    if (delta !== 0) {
      const ripple = (current: SceneDivider[]) =>
        current
          .map((divider) =>
            divider.line > changed
              ? { ...divider, line: Math.max(0, divider.line + delta) }
              : divider,
          )
          .sort((a, b) => a.line - b.line);
      setSceneDividers(ripple);
      setPartDividers(ripple);
    }
    const next = own.join("\n");
    if (side === "action") {
      setAction(next);
    } else {
      const other = action.split("\n");
      if (delta > 0) other.splice(changed, 0, ...Array(delta).fill(""));
      else if (delta < 0) {
        // Only remove empty action rows within the deleted dialogue range.
        // Written directions must survive even when their dialogue is deleted.
        const end = Math.min(other.length, changed - delta);
        for (let row = end - 1; row >= changed; row--) {
          if (other[row].trim() === "") other.splice(row, 1);
        }
      }
      while (other.length < own.length) other.push("");
      setDialogue(next);
      setAction(other.join("\n"));
    }
    if (caret != null) {
      const target = side === "action" ? actionRef.current : dialogueRef.current;
      pendingSelectionRef.current = {
        side,
        position: caret + caretShift,
        scrollTop: target?.scrollTop ?? 0,
        scrollLeft: target?.scrollLeft ?? 0,
        workspaceScrollTop: workspaceRef.current?.scrollTop ?? 0,
        workspaceScrollLeft: workspaceRef.current?.scrollLeft ?? 0,
      };
    }
  };
  const syncScene = (value: string, caret: number | null) => {
    const oldRows = sceneText.split("\n"),
      nextRows = value.split("\n"),
      delta = nextRows.length - oldRows.length;
    let changed = 0;
    while (
      changed < Math.min(oldRows.length, nextRows.length) &&
      oldRows[changed] === nextRows[changed]
    )
      changed++;
    if (delta) {
      setSceneDividers((current) =>
        current.map((divider) =>
          divider.line > changed
            ? { ...divider, line: Math.max(0, divider.line + delta) }
            : divider,
        ),
      );
    }
    setSceneText(nextRows.join("\n"));
    if (caret != null)
      pendingSelectionRef.current = {
        side: "scene",
        position: caret,
        scrollTop: sceneRef.current?.scrollTop ?? 0,
        scrollLeft: sceneRef.current?.scrollLeft ?? 0,
        workspaceScrollTop: workspaceRef.current?.scrollTop ?? 0,
        workspaceScrollLeft: workspaceRef.current?.scrollLeft ?? 0,
      };
  };
  const normalize = () => {
    setFirstCutName("1");
    setCuts((v) =>
      [...v]
        .sort((a, b) => a.line - b.line)
        .map((c, i) => ({ ...c, name: String(i + 2) })),
    );
  };
  const startCutNameEdit = (id: string, name: string) => {
    setEditingCutNameId(id);
    setCutNameDraft(name);
  };
  const commitCutName = () => {
    const id = editingCutNameId,
      name = cutNameDraft.trim();
    setEditingCutNameId(null);
    if (!id || !name) return;
    const entries = [
      { id: "first-cut", name: id === "first-cut" ? name : firstCutName },
      ...sortedCuts.map((cut) => ({
        id: cut.id,
        name: cut.id === id ? name : cut.name,
      })),
    ];
    const duplicates = entries.filter((entry) => entry.name === name);
    const renamed = new Map<string, string>();
    if (duplicates.length > 1)
      duplicates.forEach((entry, index) =>
        renamed.set(entry.id, `${name}${String.fromCharCode(65 + index)}`),
      );
    else renamed.set(id, name);
    setFirstCutName(renamed.get("first-cut") ?? entries[0].name);
    setCuts((current) =>
      current.map((cut) => ({
        ...cut,
        name: renamed.get(cut.id) ??
          entries.find((entry) => entry.id === cut.id)?.name ??
          cut.name,
      })),
    );
  };
  const applyHistory = (nextIndex: number) => {
    const history = historyRef.current,
      snapshot = history[nextIndex];
    if (!snapshot) return;
    boundaryRetimeBase.current=null;
    window.dispatchEvent(new Event('sso:history-change'));
    historyIndexRef.current = nextIndex;
    historyGroupRef.current = null;
    playbackRunRef.current += 1;
    window.speechSynthesis?.cancel();
    stopPlaybackClock();
    setSpeaking(false);
    setAction(snapshot.action);
    setDialogue(snapshot.dialogue);
    setSceneText(snapshot.sceneText ?? "");
    setFirstCutName(snapshot.firstCutName ?? "1");
    setCuts(snapshot.cuts.map((cut) => ({ ...cut })));
    skipNextRetime.current=true;
    if(snapshot.media) updateMedia({...snapshot.media,mode:media.mode,previewFrame:media.previewFrame});
    setSceneDividers(
      (snapshot.sceneDividers ?? []).map((divider) => ({ ...divider })),
    );
    setPartDividers(
      (snapshot.partDividers ?? []).map((divider) => ({ ...divider })),
    );
    if (snapshot.focusSide && media.mode==='scenario') {
      const target =
        snapshot.focusSide === "scene"
          ? sceneRef.current
          : snapshot.focusSide === "action"
            ? actionRef.current
            : dialogueRef.current;
      pendingSelectionRef.current = {
        side: snapshot.focusSide,
        position: snapshot.selectionStart,
        end: snapshot.selectionEnd,
        scrollTop: target?.scrollTop ?? 0,
        scrollLeft: target?.scrollLeft ?? 0,
        workspaceScrollTop: snapshot.workspaceScrollTop,
        workspaceScrollLeft: snapshot.workspaceScrollLeft,
      };
    }
  };
  const handleHistoryKeyDown = (e: React.KeyboardEvent | KeyboardEvent) => {
    if(e.defaultPrevented)return;
    if (!(e.ctrlKey || e.metaKey) || e.altKey || ('nativeEvent' in e ? e.nativeEvent.isComposing : e.isComposing))
      return;
    if (eventElement(e)?.tagName==='INPUT') return;
    const key = e.key.toLowerCase(),
      undo = key === "z" && !e.shiftKey,
      redo = key === "y" || (key === "z" && e.shiftKey);
    if (!undo && !redo) return;
    e.preventDefault();
    applyHistory(
      historyIndexRef.current + (redo ? 1 : -1),
    );
  };
  const addCut = (line: number) =>
    setCuts((v) => {
      if (v.some((c) => c.line === line)) return v;
      if (autoNormalize) return [...v, { id: crypto.randomUUID(), name: "", line, trimRows: 0 }]
        .sort((a, b) => a.line - b.line)
        .map((cut, index) => ({ ...cut, name: String(index + 2) }));
      const ordered = [...v].sort((a, b) => a.line - b.line),
        insert = ordered.filter((c) => c.line < line).length,
        prevName = insert === 0 ? "1" : ordered[insert - 1].name;
      let before = prevName + "A",
        after = prevName + "B";
      const m = prevName.match(/^(.*?)([A-Z])$/);
      if (m) {
        before = prevName;
        after =
          m[1] + String.fromCharCode(Math.min(90, m[2].charCodeAt(0) + 1));
      }
      if (insert > 0)
        ordered[insert - 1] = { ...ordered[insert - 1], name: before };
      if (insert === ordered.length) {
        const numeric = Number.parseInt(prevName, 10);
        before = prevName;
        after = String(Number.isFinite(numeric) ? numeric + 1 : insert + 2);
        if (insert > 0)
          ordered[insert - 1] = { ...ordered[insert - 1], name: before };
      }
      return [
        ...ordered,
        { id: crypto.randomUUID(), name: after, line, trimRows: 0 },
      ].sort((a, b) => a.line - b.line);
    });
  const moveCuts = (id: string, line: number) =>
    {
      const v=cuts;
      const moving = v.find((c) => c.id === id);
      if (!moving) return;
      const ids = selectedCutIds.has(id) ? selectedCutIds : new Set([id]),
        delta = line - dragAnchorLine.current,
        occupied = new Set(v.filter((c) => !ids.has(c.id)).map((c) => c.line));
      const updated = v
        .map((c) => {
          if (!ids.has(c.id)) return c;
          const start = dragStartLines.current.get(c.id) ?? c.line,
            next = Math.max(1, Math.min(lines - 1, start + delta));
          return occupied.has(next) || next === c.line ? c : { ...c, line: next, manual: c.locked ? true : false };
        })
        .sort((a, b) => a.line - b.line);
      if(updated.every((cut,index)=>cut===v[index]))return;
      setCuts(updated);
      const durations={...media.cutDurations};
      v.forEach((cut,index)=>{if(ids.has(cut.id)&&!cut.locked){delete durations[cut.id];delete durations[index?v[index-1].id:'first'];}});
      updateMedia(current=>({...current,cutDurations:durations}));
    };
  const dragMove = (e: React.PointerEvent) => {
    if ((!dragId && !resizeId) || !cutLayerRef.current) return;
    const rect = cutLayerRef.current.getBoundingClientRect(),
      row = Math.max(
        1,
        Math.min(
          lines - 1,
          Math.floor((e.clientY - rect.top - 42) / (fontSize * 1.55)),
        ),
      );
    if (dragId) {
      const distance = e.clientY - dragPointerAnchor.current.y +
        (workspaceRef.current?.scrollTop ?? 0) - dragPointerAnchor.current.scrollTop;
      moveCuts(dragId, dragAnchorLine.current + Math.round(distance / (fontSize * 1.55)));
    }
    if (resizeId)
      setCuts((v) =>
        v.map((c) =>
          c.id === resizeId ? { ...c, trimRows: Math.max(0, row - c.line) } : c,
        ),
      );
  };
  const resizeColumns = (e: React.PointerEvent) => {
    if (!splitDragging || !workspaceRef.current) return;
    const panels = workspaceRef.current.querySelectorAll<HTMLElement>(
        ".editor-panel:not(.scene-panel)",
      ),
      actionRect = panels[0]?.getBoundingClientRect(),
      dialogueRect = panels[1]?.getBoundingClientRect();
    if (!actionRect || !dialogueRect) return;
    const usable = Math.max(1, dialogueRect.right - actionRect.left - 8),
      left = e.clientX - actionRect.left;
    setSplit(Math.max(25, Math.min(75, (left / usable) * 100)));
  };
  const resizeSceneColumn = (e: React.PointerEvent) => {
    if (!sceneWidthDragging || !structurePanelsRef.current) return;
    const rect = structurePanelsRef.current.getBoundingClientRect(),
      panelCount = structureView === "both" ? 2 : 1;
    setSceneWidth(
      Math.max(120, Math.min(520, (e.clientX - rect.left) / panelCount)),
    );
  };
  const stopVoicevoxAudio = () => {
    voicevoxAudioRef.current?.pause();
    voicevoxAudioRef.current = null;
    if (voicevoxObjectUrlRef.current) {
      URL.revokeObjectURL(voicevoxObjectUrlRef.current);
      voicevoxObjectUrlRef.current = null;
    }
  };
  const connectVoicevox = async () => {
    const base = voicevoxUrl.trim().replace(/\/+$/, "");
    setVoicevoxStatus("接続中…");
    try {
      const response = await fetch(`${base}/speakers`);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const values = (await response.json()) as {
        name: string;
        styles: { id: number; name: string }[];
      }[];
      const styles = values.flatMap((voice) =>
        voice.styles.map((style) => ({
          id: style.id,
          name: style.name,
          speaker: voice.name,
        })),
      );
      if (!styles.length) throw new Error("話者が見つかりません");
      setVoicevoxStyles(styles);
      setVoicevoxSpeakerStyles((current) => {
        const next = { ...current };
        for (const speaker of speakers)
          if (next[speaker] == null) next[speaker] = styles[0].id;
        return next;
      });
      setVoicevoxStatus(`接続済み（${styles.length}スタイル）`);
      setPlaybackEngine("voicevox");
    } catch (error) {
      setVoicevoxStyles([]);
      setPlaybackEngine("browser");
      setVoicevoxStatus(
        `接続失敗：${error instanceof Error ? error.message : "VOICEVOXを確認してください"}`,
      );
    }
  };
  const toggleSpeech = () => {
    const restoreSelection = () => {
      const target = dialogueRef.current;
      playbackSelectionRef.current = null;
      if (!target) return;
      target.focus({ preventScroll: true });
    };
    if (speaking) {
      playbackRunRef.current += 1;
      window.speechSynthesis?.cancel();
      stopVoicevoxAudio();
      stopPlaybackClock();
      setSpeaking(false);
      restoreSelection();
      return;
    }
    const cursor = dialogueRef.current?.selectionStart ?? 0,
      originalEnd = dialogueRef.current?.selectionEnd ?? cursor,
      before = dialogue.slice(0, cursor),
      activeBefore = [...before.matchAll(/^\s*[［\[]([^\]］]+)[\]］]/gm)].at(
        -1,
      )?.[1],
      remaining = dialogue.slice(cursor).split("\n"),
      startRow = before.split("\n").length - 1,
      queue: (
        | { speaker: string; body: string; start: number; end: number }
        | { pauseFrames: number; position: number }
      )[] = [];
    let activeSpeaker = activeBefore ?? "",
      absoluteStart = cursor;
    for (let offset = 0; offset < remaining.length; offset++) {
      const line = remaining[offset],
        lineStart = absoluteStart,
        row = startRow + offset,
        trimmed = row < (media.firstCutTrimRows??0) || sortedCuts.some(
          (cut) => row >= cut.line && row < cut.line + (cut.trimRows ?? 0),
        );
      absoluteStart += line.length + (offset < remaining.length - 1 ? 1 : 0);
      if (trimmed) continue;
      const parsed = parseDialogue(line);
      if (parsed) {
        activeSpeaker = parsed.speaker;
        if (parsed.body) {
          const prefix = line.match(/^\s*[［\[][^\]］]+[\]］]\s*/)?.[0]
              .length ?? 0,
            start = lineStart + prefix;
          queue.push({
            speaker: parsed.speaker,
            body: parsed.body,
            start,
            end: start + parsed.body.length,
          });
        }
      } else if (line.trim()) {
        const body = line.trim(),
          leading = line.length - line.trimStart().length,
          start = lineStart + leading;
        queue.push({
          speaker: activeSpeaker,
          body,
          start,
          end: start + body.length,
        });
      } else queue.push({ pauseFrames: 6, position: lineStart });
    }
    if (!queue.some((item) => "body" in item)) return;
    setPlaybackFrameValue(timelineFrameAtOffset(cursor));
    setPlaybackCursor(cursor);
    playbackSelectionRef.current = { start: cursor, end: originalEnd };
    const run = ++playbackRunRef.current;
    window.speechSynthesis?.cancel();
    stopVoicevoxAudio();
    setSpeaking(true);
    const playNext = async (index: number) => {
      if (run !== playbackRunRef.current) return;
      if (index >= queue.length) {
        stopPlaybackClock();
        setSpeaking(false);
        restoreSelection();
        return;
      }
      const item = queue[index];
      if ("pauseFrames" in item) {
        movePlaybackCursor(item.position);
        startPlaybackClock();
        window.setTimeout(
          () => {
            stopPlaybackClock();
            void playNext(index + 1);
          },
          (item.pauseFrames / FPS) * 1000,
        );
        return;
      }
      const target = dialogueRef.current;
      target?.focus({ preventScroll: true });
      movePlaybackCursor(item.start);
      if (playbackEngine === "voicevox") {
        const styleId =
          voicevoxSpeakerStyles[item.speaker] ?? voicevoxStyles[0]?.id;
        if (styleId == null) {
          stopPlaybackClock();
          setSpeaking(false);
          restoreSelection();
          window.alert("VOICEVOXへ接続し、話者スタイルを設定してください。");
          return;
        }
        try {
          const base = voicevoxUrl.trim().replace(/\/+$/, ""),
            queryResponse = await fetch(
              `${base}/audio_query?text=${encodeURIComponent(item.body)}&speaker=${styleId}`,
              { method: "POST" },
            );
          if (!queryResponse.ok)
            throw new Error(`音声クエリ HTTP ${queryResponse.status}`);
          const query = (await queryResponse.json()) as Record<string, unknown>;
          query.speedScale = Math.max(
            0.5,
            Math.min(2, playbackRate * (syncPlaybackRate ? cps / 8 : 1)),
          );
          const audioResponse = await fetch(
            `${base}/synthesis?speaker=${styleId}`,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(query),
            },
          );
          if (!audioResponse.ok)
            throw new Error(`音声合成 HTTP ${audioResponse.status}`);
          if (run !== playbackRunRef.current) return;
          const objectUrl = URL.createObjectURL(await audioResponse.blob()),
            audio = new Audio(objectUrl);
          voicevoxObjectUrlRef.current = objectUrl;
          voicevoxAudioRef.current = audio;
          audio.onended = () => {
            stopPlaybackClock();
            stopVoicevoxAudio();
            void playNext(index + 1);
          };
          audio.onerror = () => {
            stopPlaybackClock();
            stopVoicevoxAudio();
            setSpeaking(false);
            restoreSelection();
          };
          await audio.play();
          startPlaybackClock({
            start: item.start,
            end: item.end,
            durationSeconds:
              Number.isFinite(audio.duration) && audio.duration > 0
                ? audio.duration
                : Math.max(0.1, item.body.length / cps),
          });
        } catch (error) {
          if (run !== playbackRunRef.current) return;
          stopVoicevoxAudio();
          stopPlaybackClock();
          setSpeaking(false);
          restoreSelection();
          window.alert(
            `VOICEVOXで再生できませんでした。\n${error instanceof Error ? error.message : "接続を確認してください"}`,
          );
        }
        return;
      }
      const utterance = new SpeechSynthesisUtterance(item.body);
      utterance.lang = "ja-JP";
      utterance.pitch = speakerPitch[item.speaker] ?? 1;
      utterance.rate = Math.max(
        0.5,
        Math.min(2, playbackRate * (syncPlaybackRate ? cps / 8 : 1)),
      );
      utterance.onerror = () => {
        if (run !== playbackRunRef.current) return;
        stopPlaybackClock();
        setSpeaking(false);
        restoreSelection();
      };
      // The browser voice duration cannot be predicted reliably from the
      // character count or the rate value. Let the engine's boundary events
      // drive the caret, while the clock follows the actual elapsed audio.
      utterance.onstart = () => startPlaybackClock();
      utterance.onboundary = (event) => {
        if (run !== playbackRunRef.current) return;
        movePlaybackCursor(item.start + event.charIndex);
      };
      utterance.onend = () => {
        stopPlaybackClock();
        void playNext(index + 1);
      };
      speechSynthesis.speak(utterance);
    };
    void playNext(0);
  };
  const beginDrag = (e: React.PointerEvent, id: string) => {
    e.preventDefault();
    dragPointerAnchor.current = {
      y: e.clientY,
      scrollTop: workspaceRef.current?.scrollTop ?? 0,
    };
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    const next = new Set(selectedCutIds);
    if (e.shiftKey) {
      if (next.has(id)) next.delete(id);
      else next.add(id);
    } else if (!next.has(id)) {
      next.clear();
      next.add(id);
    }
    if (!next.has(id)) return;
    setSelectedCutIds(next);
    dragAnchorLine.current = cuts.find((item) => item.id === id)?.line ?? 0;
    dragStartLines.current = new Map(
      cuts
        .filter((item) => next.has(item.id))
        .map((item) => [item.id, item.line]),
    );
    setDragId(id);
  };
  function nextDividerLine(dividers: SceneDivider[]) {
    const editor = dialogueRef.current;
    const start = editor ? editor.value.slice(0,editor.selectionStart).split('\n').length-1 : 0;
    const occupied = new Set(dividers.map(divider=>divider.line));
    let row = start;
    while(occupied.has(row)) row++;
    return row;
  }
  const addSceneDivider = (line: number) =>
    setSceneDividers((current) =>
      current.some((divider) => divider.line === line)
        ? current
        : [
            ...current,
            { id: crypto.randomUUID(), line, color: "#8b8b8b", text: "" },
          ].sort((a, b) => a.line - b.line),
    );
  const addPartDivider = (line: number) =>
    setPartDividers((current) =>
      current.some((divider) => divider.line === line)
        ? current
        : [
            ...current,
            { id: crypto.randomUUID(), line, color: "#596f86", text: "" },
          ].sort((a, b) => a.line - b.line),
    );
  const beginSceneDrag = (e: React.PointerEvent, id: string) => {
    e.preventDefault();
    e.stopPropagation();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    setSceneDragId(id);
  };
  const moveSceneDivider = (e: React.PointerEvent) => {
    if (!sceneDragId || !scenePanelRef.current) return;
    const rect = scenePanelRef.current.getBoundingClientRect(),
      maxRow = Math.max(
        sceneDisplayLines - 1,
        Math.floor((rect.height - 42) / (fontSize * 1.55)) - 1,
      ),
      rawRow = Math.max(
        0,
        Math.min(
          maxRow,
          Math.floor((e.clientY - rect.top - 42) / (fontSize * 1.55)),
        ),
      ),
      nearestCut = [0, ...sortedCuts.map((cut) => cut.line)].reduce(
        (nearest, line) =>
          Math.abs(line - rawRow) < Math.abs(nearest - rawRow) ? line : nearest,
        0,
      ),
      row = Math.abs(nearestCut - rawRow) <= 1 ? nearestCut : rawRow;
    setSceneDividers((current) => {
      if (current.some((divider) => divider.id !== sceneDragId && divider.line === row))
        return current;
      return current
        .map((divider) =>
          divider.id === sceneDragId ? { ...divider, line: row } : divider,
        )
        .sort((a, b) => a.line - b.line);
    });
  };
  const movePartDivider = (e: React.PointerEvent) => {
    if (!partDragId || !partPanelRef.current) return;
    const rect = partPanelRef.current.getBoundingClientRect(),
      maxRow = Math.max(
        sceneDisplayLines - 1,
        Math.floor((rect.height - 42) / (fontSize * 1.55)) - 1,
      ),
      rawRow = Math.max(
        0,
        Math.min(
          maxRow,
          Math.floor((e.clientY - rect.top - 42) / (fontSize * 1.55)),
        ),
      ),
      nearestCut = [0, ...sortedCuts.map((cut) => cut.line)].reduce(
        (nearest, line) =>
          Math.abs(line - rawRow) < Math.abs(nearest - rawRow) ? line : nearest,
        0,
      ),
      row = Math.abs(nearestCut - rawRow) <= 1 ? nearestCut : rawRow;
    setPartDividers((current) => {
      if (current.some((divider) => divider.id !== partDragId && divider.line === row))
        return current;
      return current
        .map((divider) =>
          divider.id === partDragId ? { ...divider, line: row } : divider,
        )
        .sort((a, b) => a.line - b.line);
    });
  };
  const beginResize = (e: React.PointerEvent, id: string) => {
    e.preventDefault();
    e.stopPropagation();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    setResizeId(id);
  };
  const startDurationEdit = (cut: Cut, currentFrames: number) => {
    setDurationDraft(
      plus(cut.manual && cut.frames != null ? cut.frames : currentFrames),
    );
    setEditingDurationId(cut.id);
  };
  const commitDuration = (cut: Cut) => {
    const frames = parseDurationFrames(durationDraft);
    if (frames == null || !Number.isSafeInteger(frames)) {
      setEditingDurationId(null);
      return;
    }
    const index=sortedCuts.findIndex(item=>item.id===cut.id);
    const cutId=index>0?sortedCuts[index-1].id:'first';
    updateMedia(current=>({...current,cutDurations:{...current.cutDurations,[cutId]:Math.max(1,frames)}}));
    setEditingDurationId(null);
  };
  const patternRegex = (pattern: string) => {
    const a = pattern.indexOf("A"),
      b = pattern.indexOf("B");
    if (a < 0 || b <= a) return null;
    const escape = (value: string) =>
      value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(
      `^\\s*${escape(pattern.slice(0, a))}(?<name>.+?)${escape(pattern.slice(a + 1, b))}(?<body>.*?)${escape(pattern.slice(b + 1))}\\s*$`,
    );
  };
  const formatImportedDialogue = (name: string, body: string) => {
    let value = body.trim();
    if (breakEllipsis) value = value.replace(/(・・・|…+)/g, "$1\n");
    if (breakComma) value = value.replace(/([、，,])/g, "$1\n");
    if (breakPeriod) value = value.replace(/([。．.])/g, "$1\n");
    if (breakMarks) value = value.replace(/([！？!?])/g, "$1\n");
    return value
      .split(/\n+/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => `[${name.trim()}]${line}`);
  };
  const splitImportedText = (text: string) => {
    const left: string[] = [],
      right: string[] = [];
    for (const raw of text.replace(/\r/g, "").split("\n")) {
      const line = raw.trim();
      let recognized: { name: string; body: string } | null = null;
      for (const pattern of dialoguePatterns) {
        const match = patternRegex(pattern)?.exec(line);
        if (match?.groups?.name && match.groups.body != null) {
          recognized = { name: match.groups.name, body: match.groups.body };
          break;
        }
      }
      const quoted = recognized
        ? []
        : [...line.matchAll(/([^\s「『」』]{1,20})\s*[「『](.*?)[」』]/g)];
      if (recognized) {
        for (const value of formatImportedDialogue(
          recognized.name,
          recognized.body,
        )) {
          left.push("");
          right.push(value);
        }
      } else if (quoted.length) {
        for (const match of quoted) {
          for (const value of formatImportedDialogue(match[1], match[2])) {
            left.push("");
            right.push(value);
          }
        }
      } else {
        left.push(raw);
        right.push("");
      }
    }
    return { left, right };
  };
  const importFile = async (file?: File) => {
    if (!file) return;
    window.dispatchEvent(new Event('sso:movie-stop'));
    if (speaking) toggleSpeech();
    setBusy(`${file.name} を解析中…`);
    try {
      const ext = file.name.toLowerCase().split(".").pop();
      if (ext === "json") {
        const p = JSON.parse(await file.text());
        previousMediaCuts.current=null;
        setMedia(hydrateMedia(p.desktop_media));
        window.dispatchEvent(new Event('sso:history-change'));
        mediaHistoryRef.current=[]; mediaHistoryIndex.current=-1;
        setMoviePreviewAudio(false);
        if (p.desktop_export) {
          const options=p.desktop_export;
          setGridCount(options.rows === 5 ? 5 : 6);
          setIncludeAction(options.includeAction !== false);
          setMovieShowDialogueBoard(options.showDialogueBoard??options.dialogueBold!==false);
          setMovieShowSubtitles(options.showSubtitles??options.dialogueBold!==false);
          setMovieShowCutNumber(options.showCutNumber !== false);
          setMovieShowTimecode(options.showTimecode !== false);
          setMovieIncludeAudio(options.includeAudio !== false);
          setMoviePreviewAudio(options.previewAudio === true);
        }
        setAction(p.action ?? "");
        setDialogue(
          (p.dialogue ?? "").replaceAll("［", "[").replaceAll("］", "]"),
        );
        setCps(Math.max(4, Math.min(16, Number(p.chars_per_sec ?? 8))));
        setFontSize(Number(p.font_size ?? 15));
        setMode(
          Number(p.mode) === 1
            ? "seconds"
            : Number(p.mode) === 2
              ? "frameCount"
              : "frames",
        );
        setFirstCutName(String(p.first_cut_name ?? p.cut_names?.[0] ?? "1"));
        setSceneText(String(p.scene_text ?? ""));
        setSceneDividers(
          Array.isArray(p.scene_dividers)
            ? p.scene_dividers
                .map((divider: Partial<SceneDivider>, index: number) => ({
                  id: divider.id ?? crypto.randomUUID(),
                  line: Math.max(0, Number(divider.line) || 0),
                  color: divider.color ?? "#8b8b8b",
                  text:
                    typeof divider.text === "string"
                      ? divider.text
                      : index === 0
                        ? String(p.scene_text ?? "")
                        : "",
                }))
            : [],
        );
        setPartDividers(
          Array.isArray(p.part_dividers)
            ? p.part_dividers
                .map((divider: Partial<SceneDivider>) => ({
                  id: divider.id ?? crypto.randomUUID(),
                  line: Math.max(0, Number(divider.line) || 0),
                  color: divider.color ?? "#596f86",
                  text: typeof divider.text === "string" ? divider.text : "",
                }))
                .sort((a: SceneDivider, b: SceneDivider) => a.line - b.line)
            : [],
        );
        if (
          p.structure_view === "scene" ||
          p.structure_view === "part" ||
          p.structure_view === "both"
        )
          setStructureView(p.structure_view);
        if (Number.isFinite(Number(p.scene_width)))
          setSceneWidth(Math.max(120, Math.min(520, Number(p.scene_width))));
        setDialoguePatterns(p.dialogue_patterns ?? ["A「B」", "A『B』"]);
        const oldPunctuation = Boolean(p.break_at_punctuation);
        setBreakComma(Boolean(p.break_at_comma ?? oldPunctuation));
        setBreakPeriod(Boolean(p.break_at_period ?? oldPunctuation));
        setBreakMarks(Boolean(p.break_at_exclamation_question));
        setBreakEllipsis(Boolean(p.break_at_ellipsis));
        setSpeakerColors(
          p.speaker_colors && typeof p.speaker_colors === "object"
            ? p.speaker_colors
            : {},
        );
        setSpeakerPitch(
          p.speaker_pitch && typeof p.speaker_pitch === "object"
            ? p.speaker_pitch
            : {},
        );
        setVoicevoxSpeakerStyles(
          p.voicevox_speaker_styles &&
            typeof p.voicevox_speaker_styles === "object"
            ? p.voicevox_speaker_styles
            : {},
        );
        if (typeof p.voicevox_url === "string" && p.voicevox_url.trim())
          setVoicevoxUrl(p.voicevox_url);
        if (p.playback_engine === "browser" || p.playback_engine === "voicevox")
          setPlaybackEngine(p.playback_engine);
        if (Number.isFinite(Number(p.playback_rate)))
          setPlaybackRate(Math.max(0.5, Math.min(2, Number(p.playback_rate))));
        if (typeof p.sync_playback_rate === "boolean")
          setSyncPlaybackRate(p.sync_playback_rate);
        const dialogueText = String(p.dialogue ?? ""),
          rowAt = (position: unknown) =>
            dialogueText
              .slice(0, Math.max(0, Number(position) || 0))
              .split("\n").length - 1;
        setCuts(
          (p.cuts ?? []).map(
            (
              c: Cut & {
                block?: number;
                block_no?: number;
                trim_rows?: number;
                char_pos?: number;
                trim_end_pos?: number;
              },
              i: number,
            ) => ({
              ...c,
              id: c.id ?? crypto.randomUUID(),
              name: c.name ?? p.cut_names?.[i + 1] ?? String(i + 2),
              line: c.line ?? c.block ?? c.block_no ?? rowAt(c.char_pos),
              trimRows:
                c.trimRows ??
                c.trim_rows ??
                Math.max(0, rowAt(c.trim_end_pos) - rowAt(c.char_pos)),
            }),
          ),
        );
        setSelectedCutIds(new Set());
        return;
      }
      let text = "";
      if (ext === "docx") {
        const buffer = await file.arrayBuffer();
        try {
          const mammothModule = await import("mammoth/mammoth.browser"),
            mammoth = mammothModule.default;
          text = (await mammoth.extractRawText({ arrayBuffer: buffer })).value;
        } catch {
          text = "";
        }
        if (!text.trim()) {
          const { default: JSZip } = await import("jszip"),
            zip = await JSZip.loadAsync(buffer),
            targets = Object.keys(zip.files).filter(
              (name) =>
                name === "word/document.xml" ||
                name.startsWith("word/header") ||
                name.startsWith("word/footer"),
            ),
            paragraphs: string[] = [];
          for (const name of targets) {
            const xml = await zip.file(name)?.async("string");
            if (!xml) continue;
            const document = new DOMParser().parseFromString(
              xml,
              "application/xml",
            );
            for (const paragraph of Array.from(
              document.getElementsByTagNameNS("*", "p"),
            )) {
              let value = "";
              for (const node of Array.from(
                paragraph.getElementsByTagName("*"),
              )) {
                if (node.localName === "t") value += node.textContent ?? "";
                else if (node.localName === "tab") value += "\t";
                else if (node.localName === "br" || node.localName === "cr")
                  value += "\n";
              }
              if (value.trim()) paragraphs.push(value.trim());
            }
          }
          text = paragraphs.join("\n");
        }
        if (!text.trim())
          throw new Error("Word文書から文字を取得できませんでした。");
      } else if (ext === "pdf") {
        const pdfjs = await import("pdfjs-dist");
        pdfjs.GlobalWorkerOptions.workerSrc = `${process.env.NEXT_PUBLIC_BASE_PATH ?? ""}/pdf.worker.min.mjs`;
        const pdf = await pdfjs.getDocument({
          data: new Uint8Array(await file.arrayBuffer()),
        }).promise;
        const pages: string[] = [];
        for (let n = 1; n <= pdf.numPages; n++) {
          const page = await pdf.getPage(n),
            content = await page.getTextContent(),
            items = content.items.flatMap(x => 'str' in x && x.str.trim() ? [{
              s: String(x.str), x:Number(x.transform[4]), y:Number(x.transform[5]),
            }] : []);
          const xs = new Set(items.map((x) => Math.round(x.x / 8))),
            ys = new Set(items.map((x) => Math.round(x.y / 8))),
            vertical = xs.size > ys.size * 0.65;
          if (vertical) {
            const groups = new Map<number, typeof items>();
            for (const it of items) {
              const k = Math.round(it.x / 10) * 10;
              groups.set(k, [...(groups.get(k) ?? []), it]);
            }
            pages.push(
              [...groups.entries()]
                .sort((a, b) => b[0] - a[0])
                .map(([, v]) =>
                  v
                    .sort((a, b) => b.y - a.y)
                    .map((x) => x.s)
                    .join(""),
                )
                .join("\n"),
            );
          } else {
            items.sort((a, b) =>
              Math.abs(a.y - b.y) > 4 ? b.y - a.y : a.x - b.x,
            );
            let prev = Infinity,
              row = "";
            const rows: string[] = [];
            for (const it of items) {
              if (Math.abs(prev - it.y) > 4 && row) {
                rows.push(row);
                row = "";
              }
              row += it.s;
              prev = it.y;
            }
            if (row) rows.push(row);
            pages.push(rows.join("\n"));
          }
        }
        text = pages.join("\n");
      } else text = await file.text();
      const { left, right } = splitImportedText(text);
      previousMediaCuts.current=null;
      setMoviePreviewAudio(false);
      setMedia(current => ({...initialMedia(), mode:current.mode}));
      mediaHistoryRef.current=[]; mediaHistoryIndex.current=-1;
      setAction(left.join("\n"));
      setDialogue(right.join("\n"));
      setSceneText("");
      setSceneDividers([]);
      setFirstCutName("1");
      setCuts([]);
    } catch (error) {
      window.alert(
        error instanceof Error ? error.message : "読み込みに失敗しました。",
      );
    } finally {
      setBusy("");
    }
  };
  const hasDraggedFiles = (e: React.DragEvent) =>
    Array.from(e.dataTransfer.types).includes("Files");
  const handleFileDragOver = (e: React.DragEvent) => {
    if (!hasDraggedFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    setFileDragActive(true);
  };
  const handleFileDrop = (e: React.DragEvent) => {
    if (!hasDraggedFiles(e)) return;
    e.preventDefault();
    setFileDragActive(false);
    void importFile(e.dataTransfer.files[0]);
  };
  const project = () =>
    JSON.stringify(
      {
        version: 48,
        desktop_version: 3,
        desktop_media: media,
        desktop_export: { rows:gridCount, includeAction, dialogueBold:movieDialogueBold, showDialogueBoard:movieShowDialogueBoard,showSubtitles:movieShowSubtitles, showCutNumber:movieShowCutNumber, showTimecode:movieShowTimecode, includeAudio:movieIncludeAudio, previewAudio:moviePreviewAudio },
        chars_per_sec: cps,
        mode: mode === "frames" ? 0 : mode === "seconds" ? 1 : 2,
        font_size: fontSize,
        action,
        dialogue,
        scene_text: sceneText,
        scene_dividers: sceneDividers,
        part_dividers: partDividers,
        structure_view: structureView,
        scene_width: sceneWidth,
        first_cut_name: firstCutName,
        cuts: sortedCuts,
        cut_names: sections.map((s) => s.name),
        speaker_colors: speakerColors,
        speaker_pitch: speakerPitch,
        voicevox_speaker_styles: voicevoxSpeakerStyles,
        voicevox_url: voicevoxUrl,
        playback_engine: playbackEngine,
        playback_rate: playbackRate,
        sync_playback_rate: syncPlaybackRate,
      },
      null,
      2,
    );
  const srt = () => {
    let cursor = 0,
      index = 1,
      out = "";
    const tc = (f: number) => {
      const ms = Math.round((f * 1000) / FPS);
      return `${String(Math.floor(ms / 3600000)).padStart(2, "0")}:${String(Math.floor((ms % 3600000) / 60000)).padStart(2, "0")}:${String(Math.floor((ms % 60000) / 1000)).padStart(2, "0")},${String(ms % 1000).padStart(3, "0")}`;
    };
    if(Object.keys(media.dialogueStarts).length) {
      const measured=measuredDialogueRef.current;
      const lists=movieIncludeAudio&&measured?.signature===timingSignature?measured.subtitleSections:renderSilentMovieSections().subtitleSections;
      const grouped=new Map<string,{start:number;end:number;body:string}>();
      lists.forEach((cues,i)=>cues.forEach((cue,j)=>{const key=cue.key??i+':'+j,start=mediaCuts[i].globalStart+cue.startFrame,end=mediaCuts[i].globalStart+cue.endFrame,old=grouped.get(key);grouped.set(key,{start:Math.min(old?.start??Infinity,start),end:Math.max(old?.end??0,end),body:cue.body});}));
      return [...grouped.values()].sort((a,b)=>a.start-b.start).map((cue,i)=>`${i+1}\n${tc(cue.start)} --> ${tc(cue.end)}\n${cue.body}\n\n`).join('');
    }
    for (const s of sections) {
      const body = dialogueLines
        .slice(s.start, s.end)
        .map((x) => x.replace(/^\s*[［\[][^\]］]+[\]］]/, "").trim())
        .filter(Boolean)
        .join("\n");
      if (body)
        out += `${index++}\n${tc(cursor)} --> ${tc(cursor + Math.max(1, s.frames))}\n${body}\n\n`;
      cursor += s.frames;
    }
    return out;
  };
  const voicevox = () =>
    [
      "名前,セリフ",
      ...dialogueLines
        .map(parseDialogue)
        .filter(Boolean)
        .map(
          (m) =>
            `"${m!.speaker.replaceAll('"', '""')}","${m!.body.replaceAll('"', '""')}"`,
        ),
    ].join("\r\n");
  const speakerBoardWidth = (ctx: CanvasRenderingContext2D, speaker: string) => {
    ctx.font = 'bold 52px "Yu Gothic UI",sans-serif';
    return Math.ceil(ctx.measureText(speaker).width) + 64;
  };
  const drawSpeakerBoard = (
    ctx: CanvasRenderingContext2D,
    speaker: string,
    color: string,
    x: number,
    y: number,
  ) => {
    const width = speakerBoardWidth(ctx, speaker);
    ctx.save();
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.roundRect(x + 2, y + 2, width - 4, 92, 12);
    ctx.fill();
    ctx.font = 'bold 52px "Yu Gothic UI",sans-serif';
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.lineWidth = 5;
    ctx.strokeStyle = "#000";
    ctx.strokeText(speaker, x + width / 2, y + 48);
    ctx.fillStyle = "#fff";
    ctx.fillText(speaker, x + width / 2, y + 48);
    ctx.restore();
    return width;
  };
  const boardPng = async (speaker: string, color: string) => {
    const c = document.createElement("canvas"),
      ctx = c.getContext("2d")!;
    const w = speakerBoardWidth(ctx, speaker);
    c.width = w;
    c.height = 96;
    drawSpeakerBoard(ctx, speaker, color, 0, 0);
    return await new Promise<Blob>((resolve, reject) =>
      c.toBlob(
        (b) => (b ? resolve(b) : reject(new Error("PNG作成失敗"))),
        "image/png",
      ),
    );
  };
  const exportXdts = async () => {
    setBusy("XDTS＋セリフボールドを作成中…");
    try {
      const zip = new JSZip(),
        root = zip.folder("storyboard_export")!,
        speakerList: string[] = [];
      dialogueLines.forEach((l) => {
        const p = parseDialogue(l);
        if (p && !speakerList.includes(p.speaker)) speakerList.push(p.speaker);
      });
      for (let i = 0; i < sections.length; i++) {
        const s = sections[i],
          dir = root.folder(`C${String(i + 1).padStart(3, "0")}`)!,
          sectionLines = dialogueLines.slice(s.start, s.end),
          dialogFrames: object[] = [];
        let cursor = 0;
        for (let row = 0; row < sectionLines.length; row++) {
          const item = parseDialogue(sectionLines[row]);
          if (item?.body) {
            const len = Math.max(
              1,
              readingFrames(`[${item.speaker}]${item.body}`, cps),
            );
            dialogFrames.push({
              frame: cursor,
              data: [{ id: 0, values: [item.speaker, item.body] }],
            });
            for (let f = cursor + 1; f < cursor + len; f++)
              dialogFrames.push({
                frame: f,
                data: [{ id: 0, values: ["SYMBOL_HYPHEN"] }],
              });
            cursor += len;
            const ci = speakerList.indexOf(item.speaker) % colors.length;
            dir.file(
              `[${safe(item.speaker)}]${safe(item.body)}.png`,
              await boardPng(item.speaker, colors[ci]),
            );
          }
          if (row < sectionLines.length - 1) cursor += 6;
        }
        const fields: {fieldId:number;tracks:{trackNo:number;frames:object[]}[]}[] = [
            { fieldId: 0, tracks: [{ trackNo: 0, frames: [] }] },
          ],
          headers: {fieldId:number;names:string[]}[] = [{ fieldId: 0, names: ["S1"] }];
        if (dialogFrames.length) {
          fields.push({
            fieldId: 3,
            tracks: [{ trackNo: 0, frames: dialogFrames }],
          });
          headers.push({ fieldId: 3, names: ["Dialog"] });
        }
        const name = `storyboard_export_${String(i + 1).padStart(3, "0")}`,
          xdts = {
            header: { cut: name, scene: "1" },
            timeTables: [
              {
                duration: Math.max(1, s.frames, cursor),
                name,
                timeTableHeaders: headers,
                fields,
              },
            ],
            version: 5,
          };
        dir.file(
          `${name}.xdts`,
          "exchangeDigitalTimeSheet Save Data\n" + JSON.stringify(xdts),
        );
      }
      root.file(
        "cast_colors.csv",
        "\ufeff名前,座布団色\r\n" +
          speakerList
            .map((s, i) => `"${s}",${colors[i % colors.length]}`)
            .join("\r\n"),
      );
      download(
        "storyboard_export.zip",
        await zip.generateAsync({ type: "blob" }),
        "application/zip",
      );
    } finally {
      setBusy("");
    }
  };
  const exportXdtsNamed = async () => {
    setBusy("XDTS＋セリフボールドを作成中…");
    try {
      const base = safe(exportName).replace(/[. ]+$/, "") || "xdts_export",
        zip = new JSZip(),
        root = zip.folder(base)!;
      if (media.mode === 'movie') {
        window.dispatchEvent(new Event('sso:movie-stop'));
        const measured = measuredDialogueRef.current;
        const cues = moviePreviewAudio && measured?.signature === timingSignature
          ? measured.subtitleSections : renderSilentMovieSections().subtitleSections;
        await writeMovieXdts(root, base, mediaCuts.map(cut => xdtsCut(cut.name)), media, mediaCuts, cues, speakerColors);
      } else for (let i = 0; i < sections.length; i++) {
        const s = sections[i],
          cutCode = xdtsCut(s.name),
          dir = root.folder(`C${cutCode}`)!,
          sectionLines = dialogueLines.slice(s.start, s.end),
          dialogFrames: object[] = [];
        let cursor = 0;
        for (let row = 0; row < sectionLines.length; row++) {
          const item = parseDialogue(sectionLines[row]);
          if (item?.body) {
            const len = Math.max(
              1,
              readingFrames(`[${item.speaker}]${item.body}`, cps),
            );
            dialogFrames.push({
              frame: cursor,
              data: [{ id: 0, values: [item.speaker, item.body] }],
            });
            for (let f = cursor + 1; f < cursor + len; f++)
              dialogFrames.push({
                frame: f,
                data: [{ id: 0, values: ["SYMBOL_HYPHEN"] }],
              });
            cursor += len;
            dir.file(
              `[${safe(item.speaker)}]${safe(item.body)}.png`,
              await boardPng(
                item.speaker,
                speakerColors[item.speaker] ??
                  colors[speakers.indexOf(item.speaker) % colors.length],
              ),
            );
          }
          if (row < sectionLines.length - 1) cursor += 6;
        }
        const fields: {fieldId:number;tracks:{trackNo:number;frames:object[]}[]}[] = [
            { fieldId: 0, tracks: [{ trackNo: 0, frames: [] }] },
          ],
          headers: {fieldId:number;names:string[]}[] = [{ fieldId: 0, names: ["S1"] }];
        if (dialogFrames.length) {
          fields.push({
            fieldId: 3,
            tracks: [{ trackNo: 0, frames: dialogFrames }],
          });
          headers.push({ fieldId: 3, names: ["Dialog"] });
        }
        const name = `${base}_${cutCode}`,
          xdts = {
            header: { cut: name, scene: "1" },
            timeTables: [
              {
                duration: Math.max(1, s.frames, cursor),
                name,
                timeTableHeaders: headers,
                fields,
              },
            ],
            version: 5,
          };
        dir.file(
          `${name}.xdts`,
          "exchangeDigitalTimeSheet Save Data\n" + JSON.stringify(xdts),
        );
      }
      root.file(
        "cast_colors.csv",
        "\ufeff名前,座布団色\r\n" +
          speakers
            .map(
              (s, i) =>
                `"${s}",${speakerColors[s] ?? colors[i % colors.length]}`,
            )
            .join("\r\n"),
      );
      download(
        `${base}.zip`,
        await zip.generateAsync({ type: "blob" }),
        "application/zip",
      );
    } catch (error) {
      window.alert(error instanceof Error ? error.message : 'XDTSを書き出せませんでした。');
    } finally {
      setBusy("");
    }
  };
  const exportStoryboard = async () => {
    setBusy('コンテ画像を作成中…');
    try {
      const name=safe(exportName);
      const body=await exportStoryboardPages({cuts:mediaCuts,media,name,rowsPerPage:gridCount,fontSize:storyFontSize,showCut:storyShowCut,showDuration:storyShowDuration,includeAction,blockWidth:storyBlockWidth,blockHeight:storyBlockHeight});
      download(name+'_storyboard.zip',body,'application/zip');
    } finally {setBusy('');}
  };
  const exportPdf = async () => {
    setBusy("縦書きPDFを作成中…");
    try {
      const pdf = new jsPDF({
          orientation: "landscape",
          unit: "mm",
          format: "a4",
        }),
        perPage = 4;
      for (let page = 0; page < Math.ceil(sections.length / perPage); page++) {
        if (page) pdf.addPage("a4", "landscape");
        const c = document.createElement("canvas");
        c.width = 1684;
        c.height = 1190;
        const ctx = c.getContext("2d")!;
        ctx.fillStyle = "#fff";
        ctx.fillRect(0, 0, c.width, c.height);
        ctx.fillStyle = "#222";
        ctx.font = 'bold 28px "Yu Gothic UI",sans-serif';
        ctx.fillText("Storyboard Script Organizer　縦書き台本", 55, 55);
        ctx.font = '18px "Yu Gothic UI",sans-serif';
        ctx.textAlign = "right";
        ctx.fillText(
          `${page + 1} / ${Math.ceil(sections.length / perPage)}`,
          1625,
          55,
        );
        ctx.textAlign = "left";
        const y0 = 90,
          colW = 390,
          pad = 18;
        for (let slot = 0; slot < perPage; slot++) {
          const idx = page * perPage + slot;
          if (idx >= sections.length) break;
          const s = sections[idx],
            x = 55 + (perPage - 1 - slot) * colW;
          ctx.strokeStyle = "#777";
          ctx.strokeRect(x, y0, colW, 1040);
          ctx.fillStyle = "#173f52";
          ctx.fillRect(x, y0, colW, 72);
          ctx.fillStyle = "#fff";
          ctx.font = 'bold 28px "Yu Gothic UI",sans-serif';
          ctx.textBaseline = "alphabetic";
          ctx.textAlign = "left";
          ctx.fillText(`CUT ${s.name}`, x + pad, y0 + 32);
          ctx.font = '19px "Yu Gothic UI",sans-serif';
          ctx.fillText(plus(s.frames), x + pad, y0 + 59);
          ctx.fillStyle = "#f2f0eb";
          ctx.fillRect(x, y0 + 72, colW, 380);
          ctx.fillStyle = "#222";
          ctx.font = 'bold 18px "Yu Gothic UI",sans-serif';
          ctx.fillText("ト書き", x + pad, y0 + 102);
          drawVertical(
            ctx,
            actionLines.slice(s.start, s.end).filter(Boolean).join("\n"),
            x + pad,
            y0 + 116,
            colW - pad * 2,
            318,
            20,
            "#222",
          );
          ctx.fillStyle = "#fffaf6";
          ctx.fillRect(x, y0 + 452, colW, 588);
          ctx.fillStyle = "#873b2b";
          ctx.font = 'bold 18px "Yu Gothic UI",sans-serif';
          ctx.textAlign = "left";
          ctx.textBaseline = "alphabetic";
          ctx.fillText("セリフ", x + pad, y0 + 484);
          const dialogueText = dialogueLines
            .slice(s.start, s.end)
            .map(parseDialogue)
            .filter(Boolean)
            .map((p) => `${p!.speaker}　${p!.body}`)
            .join("\n");
          drawVertical(
            ctx,
            dialogueText,
            x + pad,
            y0 + 500,
            colW - pad * 2,
            522,
            21,
            "#873b2b",
          );
        }
        pdf.addImage(c.toDataURL("image/jpeg", 0.92), "JPEG", 0, 0, 297, 210);
      }
      pdf.save(`${safe(exportName)}.pdf`);
    } finally {
      setBusy("");
    }
  };
  const encodePcmWav = (samples: Float32Array, sampleRate: number) => {
    const buffer = new ArrayBuffer(44 + samples.length * 2),
      view = new DataView(buffer),
      write = (offset: number, value: string) => {
        for (let i = 0; i < value.length; i++)
          view.setUint8(offset + i, value.charCodeAt(i));
      };
    write(0, "RIFF");
    view.setUint32(4, 36 + samples.length * 2, true);
    write(8, "WAVE");
    write(12, "fmt ");
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    write(36, "data");
    view.setUint32(40, samples.length * 2, true);
    for (let i = 0; i < samples.length; i++) {
      const value = Math.max(-1, Math.min(1, samples[i]));
      view.setInt16(44 + i * 2, value < 0 ? value * 32768 : value * 32767, true);
    }
    return buffer;
  };
  const applyDialogueTiming = (rendered: {sampleRate:number;pcmSections:Float32Array[];subtitleSections:MovieSubtitle[][]}) => {
    const {sampleRate}=rendered, samplesPerFrame=sampleRate/FPS;
    const output=rendered.pcmSections.length ? sections.map(section=>new Float32Array(Math.round(section.frames*samplesPerFrame))) : [];
    const cues:MovieSubtitle[][]=sections.map(()=>[]),dialogueTimings:DialogueTiming[]=[];
    rendered.subtitleSections.forEach((list,sectionIndex)=>list.forEach((cue,cueIndex)=>{
      const sourceCut=mediaCuts[sectionIndex]; if(!sourceCut)return;
      const key=cue.key??sourceCut.id+':'+cueIndex;
      const start=media.dialogueStarts[key]??sourceCut.globalStart+cue.startFrame;
      const audioEnd = start + cue.endFrame - cue.startFrame;
      const end = start + (media.dialogueDurations[key] ?? cue.endFrame - cue.startFrame);
      dialogueTimings.push({key,body:cue.body,sourceCutId:sourceCut.id,startFrame:start,endFrame:end});
      mediaCuts.forEach((cut,index)=>{
        const overlapStart=Math.max(start,cut.globalStart),overlapEnd=Math.min(end,cut.globalStart+cut.frames);
        if (overlapEnd > overlapStart) cues[index].push({...cue,key,startFrame:overlapStart-cut.globalStart,endFrame:overlapEnd-cut.globalStart});
        const audioStart = Math.max(start, cut.globalStart);
        const audioStop = Math.min(audioEnd, cut.globalStart + cut.frames);
        if (!output.length || audioStop <= audioStart) return;
        const source=rendered.pcmSections[sectionIndex];
        const sourceOffset=Math.round((cue.startFrame+audioStart-start)*samplesPerFrame),destination=Math.round((audioStart-cut.globalStart)*samplesPerFrame);
        const length=Math.min(Math.round((audioStop-audioStart)*samplesPerFrame),source.length-sourceOffset,output[index].length-destination);
        for(let i=0;i<length;i++)output[index][destination+i]+=source[sourceOffset+i];
      });
    }));
    cues.forEach(list=>list.sort((a,b)=>a.startFrame-b.startFrame));
    return {sampleRate,pcmSections:output,subtitleSections:cues,dialogueTimings};
  };
  const renderVoicevoxPcmSections = async () => {
    const requestedSignature=timingSignature;
    if (!voicevoxStyles.length)
      throw new Error(
        "再生設定でVOICEVOXへ接続し、話者スタイルを設定してください。",
      );
    type SpeechItem = { speaker: string; body: string; key:string };
    type AudioChunk =
      | { audio: AudioBuffer; body: string; speaker: string; key:string }
      | { pauseSeconds: number };
    const isTrimmed = (row: number) =>
        row < (media.firstCutTrimRows??0) || sortedCuts.some(
          (cut) => row >= cut.line && row < cut.line + (cut.trimRows ?? 0),
        ),
      lines = dialogue.split("\n"),
      sectionItems: { section: Section; items: (SpeechItem | { pauseFrames: number })[] }[] = [];
    let activeSpeaker = "";
    for (const section of sections) {
      const rows = Array.from(
          { length: Math.max(0, section.end - section.start) },
          (_, offset) => section.start + offset,
        ).filter((row) => !isTrimmed(row)),
        items: (SpeechItem | { pauseFrames: number })[] = [];
      rows.forEach((row, index) => {
        const parsed = parseDialogue(lines[row] ?? "");
        if (parsed) {
          activeSpeaker = parsed.speaker;
          if (parsed.body)
            items.push({ speaker: parsed.speaker, body: parsed.body, key:'row-'+row });
        } else if (lines[row]?.trim()) {
          items.push({ speaker: activeSpeaker, body: lines[row].trim(),key:'row-'+row });
        }
        // readingFrames adds six frames for every newline, not only blank rows.
        if (index < rows.length - 1) items.push({ pauseFrames: 6 });
      });
      sectionItems.push({ section, items });
    }
    const speechCount = sectionItems.reduce(
      (sum, entry) => sum + entry.items.filter((item) => "body" in item).length,
      0,
    );
    if (!speechCount) throw new Error("書き出すセリフがありません。");
    const audioContext = new AudioContext(),
      baseSpeed = Math.max(
        0.5,
        Math.min(2, playbackRate * (syncPlaybackRate ? cps / 8 : 1)),
      ),
      renderedSections: { frames: number; chunks: AudioChunk[] }[] = [];
    let completed = 0;
    try {
      const base = voicevoxUrl.trim().replace(/\/+$/, ""),
        synthesize = async (item: SpeechItem, speedScale: number) => {
        const styleId =
          voicevoxSpeakerStyles[item.speaker] ?? voicevoxStyles[0]?.id;
        if (styleId == null) throw new Error(`[${item.speaker}]の話者設定がありません。`);
        const queryResponse = await fetch(
          `${base}/audio_query?text=${encodeURIComponent(item.body)}&speaker=${styleId}`,
          { method: "POST" },
        );
        if (!queryResponse.ok)
          throw new Error(`音声クエリ HTTP ${queryResponse.status}`);
        const query = (await queryResponse.json()) as Record<string, unknown>;
        query.speedScale = Math.max(0.5, Math.min(2, speedScale));
        const audioResponse = await fetch(`${base}/synthesis?speaker=${styleId}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(query),
        });
        if (!audioResponse.ok)
          throw new Error(`音声合成 HTTP ${audioResponse.status}`);
        return audioContext.decodeAudioData(await audioResponse.arrayBuffer());
      };
      for (let sectionIndex = 0; sectionIndex < sectionItems.length; sectionIndex++) {
        const entry = sectionItems[sectionIndex],
          renderAtSpeed = async (speed: number, retry: boolean) => {
            const chunks: AudioChunk[] = [];
            for (const item of entry.items) {
              if ("pauseFrames" in item) {
                chunks.push({ pauseSeconds: item.pauseFrames / FPS });
              } else {
                setBusy(
                  `VOICEVOX音声を${retry ? "尺に合わせて再" : ""}生成中… ${Math.min(completed + 1, speechCount)} / ${speechCount}`,
                );
                chunks.push({
                  audio: await synthesize(item, speed),
                  body: item.body,
                  speaker: item.speaker,
                  key:item.key,
                });
                if (!retry) completed++;
              }
            }
            return chunks;
          };
        let chunks = await renderAtSpeed(baseSpeed, false);
        const pauseDuration = chunks.reduce(
            (sum, chunk) => sum + ("pauseSeconds" in chunk ? chunk.pauseSeconds : 0),
            0,
          ),
          speechDuration = chunks.reduce(
            (sum, chunk) => sum + ("audio" in chunk ? chunk.audio.duration : 0),
            0,
          ),
          targetDuration = entry.section.frames / FPS,
          availableSpeechDuration = Math.max(0.01, targetDuration - pauseDuration);
        if (speechDuration > availableSpeechDuration * 1.01) {
          const adjustedSpeed = Math.min(
            2,
            baseSpeed * (speechDuration / availableSpeechDuration) * 1.01,
          );
          if (adjustedSpeed > baseSpeed + 0.01)
            chunks = await renderAtSpeed(adjustedSpeed, true);
        }
        renderedSections.push({ frames: entry.section.frames, chunks });
      }
      const sampleRate =
          renderedSections
            .flatMap((entry) => entry.chunks)
            .find(
              (chunk): chunk is { audio: AudioBuffer; body: string; speaker: string; key:string } =>
                "audio" in chunk,
            )
            ?.audio.sampleRate ?? 24000,
        totalSamples = Math.round((total / FPS) * sampleRate),
        sectionLengths = renderedSections.map((entry) =>
          Math.round((entry.frames / FPS) * sampleRate),
        ),
        previousSamples = sectionLengths
          .slice(0, -1)
          .reduce((sum, value) => sum + value, 0);
      if (sectionLengths.length)
        sectionLengths[sectionLengths.length - 1] = Math.max(
          0,
          totalSamples - previousSamples,
        );
      const subtitleSections: {
          startFrame: number;
          endFrame: number;
          body: string;
          speaker: string;
          key?:string;
        }[][] = [],
        pcmSections = renderedSections.map(
        (entry, sectionIndex) => {
          const output = new Float32Array(Math.max(sectionLengths[sectionIndex],Math.ceil(entry.chunks.reduce((sum,chunk)=>sum+("audio" in chunk?chunk.audio.duration:chunk.pauseSeconds),0)*sampleRate)));
          const cues: {
            startFrame: number;
            endFrame: number;
            body: string;
            speaker: string;
            key?:string;
          }[] = [];
          let position = 0;
          const sectionEnd = output.length;
        for (const chunk of entry.chunks) {
          if (position >= sectionEnd) break;
          if ("pauseSeconds" in chunk) {
            position = Math.min(
              sectionEnd,
              position + Math.round(chunk.pauseSeconds * sampleRate),
            );
            continue;
          }
          const channels = Array.from(
              { length: chunk.audio.numberOfChannels },
              (_, channel) => chunk.audio.getChannelData(channel),
            ),
            length = Math.min(
              sectionEnd - position,
              Math.round(chunk.audio.duration * sampleRate),
            );
          const startFrame = Math.floor((position / sampleRate) * FPS),
            endFrame = Math.max(
              startFrame + 1,
              Math.ceil(((position + length) / sampleRate) * FPS),
            );
          cues.push({
            startFrame,
            endFrame,
            body: chunk.body,
            speaker: chunk.speaker,
            key:chunk.key,
          });
          for (let i = 0; i < length; i++) {
            const sourceIndex = Math.min(
                channels[0].length - 1,
                Math.floor((i / sampleRate) * chunk.audio.sampleRate),
              ),
              value = channels.reduce(
                (sum, channel) => sum + channel[sourceIndex],
                0,
              );
              output[position + i] = value / channels.length;
          }
          position += length;
        }
        // Pad a short cut with silence, or finish after truncating a cut that
        // is still too long even at VOICEVOX's maximum speed.
        position = sectionEnd;
          subtitleSections.push(cues);
          return output;
        },
      );
      setBusy("WAVファイルを作成中…");
      const rendered=applyDialogueTiming({ sampleRate, pcmSections, subtitleSections });
      if(timingSignatureRef.current===requestedSignature){measuredDialogueRef.current={signature:requestedSignature,subtitleSections:rendered.subtitleSections};setMeasuredDialogueTiming({signature:requestedSignature,timings:rendered.dialogueTimings});}
      return rendered;
    } finally {
      await audioContext.close();
      setBusy("");
    }
  };
  const exportVoicevoxWav = async (name: string) => {
    const { sampleRate, pcmSections } = await renderVoicevoxPcmSections();
    const zip = new JSZip(), used = new Set<string>();
    for (const group of mediaExportGroups(mediaExportUnit)) {
      const length = group.indexes.reduce(
          (sum, index) => sum + (pcmSections[index]?.length ?? 0),
          0,
        ),
        output = new Float32Array(length);
      let position = 0;
      for (const index of group.indexes) {
        const samples = pcmSections[index] ?? new Float32Array();
        output.set(samples, position);
        position += samples.length;
      }
      let filename = `${safe(group.name)}.wav`, suffix = 2;
      while (used.has(filename)) filename = `${safe(group.name)}_${suffix++}.wav`;
      used.add(filename);
      zip.file(filename, encodePcmWav(output, sampleRate));
    }
    download(`${name}_wav.zip`, await zip.generateAsync({ type: "blob" }), "application/zip");
  };
  const renderSilentMovieSections = (exportAudio = false) => {
    const sampleRate = 24000,
      pcmSections: Float32Array[] = [],
      subtitleSections: {
        startFrame: number;
        endFrame: number;
        body: string;
        speaker: string;
        key?:string;
      }[][] = [];
    let activeSpeaker = "";
    sections.forEach((section) => {
      const cues: {
          startFrame: number;
          endFrame: number;
          body: string;
          speaker: string;
          key?:string;
        }[] = [],
        rows = dialogueLines.slice(section.start, section.end).map((line,index)=>({line,row:section.start+index})).filter(({row})=>row >= (media.firstCutTrimRows??0) && !sortedCuts.some(c=>row>=c.line&&row<c.line+(c.trimRows??0)));
      let position = 0;
      rows.forEach(({line,row}, index) => {
        const parsed = parseDialogue(line);
        let body = "", speaker = activeSpeaker;
        if (parsed) {
          activeSpeaker = parsed.speaker;
          speaker = parsed.speaker;
          body = parsed.body;
        } else if (line.trim()) {
          body = line.trim();
        }
        if (body) {
          const duration = Math.max(1, readingFrames(body, cps));
          cues.push({
            startFrame: position,
            endFrame: position + duration,
            body,
            speaker,
            key: "row-"+row,
          });
          position += duration;
        }
        if (index < rows.length - 1) position += 6;
      });
      subtitleSections.push(cues);
    });
    const timing = applyDialogueTiming({ sampleRate, pcmSections, subtitleSections });
    if (exportAudio) timing.pcmSections = sections.map(section=>new Float32Array(Math.round(section.frames*sampleRate/FPS)));
    return timing;
  };
  const exportMovieZipWithFfmpeg = async (name: string) => {
    await prepareMediaImages(media);
    const { FFmpeg } = await import("@ffmpeg/ffmpeg"),
      ffmpeg = new FFmpeg(),
      basePath = process.env.NEXT_PUBLIC_BASE_PATH ?? "",
      { sampleRate, pcmSections, subtitleSections } = movieIncludeAudio
        ? await renderVoicevoxPcmSections()
        : renderSilentMovieSections(true),
      zip = new JSZip(),
      canvas = document.createElement("canvas");
    canvas.width = 1920;
    canvas.height = 1080;
    const ctx = canvas.getContext("2d", { alpha: false });
    if (!ctx) throw new Error("映像用Canvasを作成できませんでした。");
    const movieGroups = mediaExportGroups(mediaExportUnit);
    let activeGroup = 0;
    ffmpeg.on("progress", ({ progress }) => {
      setBusy(
        `MP4を生成中… ${activeGroup + 1} / ${movieGroups.length}（${Math.max(0, Math.min(100, Math.round(progress * 100)))}%）`,
      );
    });
    setBusy("MP4エンジンを読み込んでいます…");
    try {
      const loadController = new AbortController();
      const loadTimeout = window.setTimeout(() => loadController.abort(), 60_000);
      try {
        await ffmpeg.load(
          {
            classWorkerURL: `${window.location.origin}${basePath}/ffmpeg/ffmpeg-worker.js`,
            coreURL: `${window.location.origin}${basePath}/ffmpeg/ffmpeg-core.js`,
            wasmURL: `${window.location.origin}${basePath}/ffmpeg/ffmpeg-core.wasm`,
          },
          { signal: loadController.signal },
        );
      } catch (error) {
        if (loadController.signal.aborted) {
          throw new Error("MP4エンジンの読み込みがタイムアウトしました。ページを再読み込みして、もう一度お試しください。");
        }
        const detail =
          error instanceof Error
            ? error.message
            : typeof error === "string"
              ? error
              : String(error);
        throw new Error(`MP4エンジンを読み込めませんでした。${detail}`);
      } finally {
        window.clearTimeout(loadTimeout);
      }
      for (let groupIndex = 0; groupIndex < movieGroups.length; groupIndex++) {
        activeGroup = groupIndex;
        const group = movieGroups[groupIndex],
          outputName = safe(group.name),
          framePrefix = `group_${groupIndex}_frame_`,
          wavName = `group_${groupIndex}.wav`,
          mp4Name = `group_${groupIndex}.mp4`,
          groupFrames = group.indexes.reduce(
            (sum, index) => sum + sections[index].frames,
            0,
          ),
          groupAudioLength = group.indexes.reduce(
            (sum, index) => sum + (pcmSections[index]?.length ?? 0),
            0,
          ),
          groupAudio = new Float32Array(groupAudioLength);
        let audioPosition = 0;
        for (const sectionIndex of group.indexes) {
          const samples = pcmSections[sectionIndex] ?? new Float32Array();
          groupAudio.set(samples, audioPosition);
          audioPosition += samples.length;
        }
        const frameNames: string[] = [];
        let groupFrame = 0;
        for (const sectionIndex of group.indexes) {
          const section = sections[sectionIndex];
          for (let frameIndex = 0; frameIndex < section.frames; frameIndex++) {
            const frameName = `${framePrefix}${String(groupFrame).padStart(6, "0")}.png`;
            await prepareMovieFrame(media,mediaCuts[sectionIndex].globalStart+frameIndex);
          drawMoviePreview(ctx, {media,frame:mediaCuts[sectionIndex].globalStart+frameIndex,cuts:mediaCuts,speakerColors,subtitleSections,showCutNumber:movieShowCutNumber,showTimecode:movieShowTimecode,dialogueBold:movieDialogueBold,showDialogueBoard:movieShowDialogueBoard,showSubtitles:movieShowSubtitles});
            const png = await new Promise<Blob>((resolve, reject) =>
              canvas.toBlob(
                (blob) => (blob ? resolve(blob) : reject(new Error("画像生成に失敗しました。"))),
                "image/png",
              ),
            );
            await ffmpeg.writeFile(frameName, new Uint8Array(await png.arrayBuffer()));
            frameNames.push(frameName);
            groupFrame++;
          }
        }
        await ffmpeg.writeFile(
          wavName,
          new Uint8Array(encodePcmWav(groupAudio, sampleRate)),
        );
        const duration = (groupFrames / FPS).toFixed(6),
          exitCode = await ffmpeg.exec([
            "-framerate",
            String(FPS),
            "-i",
            `${framePrefix}%06d.png`,
            "-i",
            wavName,
            "-t",
            duration,
            "-c:v",
            "libx264",
            "-preset",
            "ultrafast",
            "-tune",
            "stillimage",
            "-pix_fmt",
            "yuv420p",
            "-r",
            String(FPS),
            "-c:a",
            "aac",
            "-b:a",
            "128k",
            "-movflags",
            "+faststart",
            "-shortest",
            mp4Name,
          ]);
        if (exitCode !== 0)
          throw new Error(`${outputName} のMP4生成に失敗しました。`);
        const movie = await ffmpeg.readFile(mp4Name);
        if (typeof movie === "string") throw new Error("MP4データを取得できませんでした。");
        zip.file(`${outputName}.mp4`, movie);
        await Promise.all([
          ...frameNames.map((frameName) => ffmpeg.deleteFile(frameName)),
          ffmpeg.deleteFile(wavName),
          ffmpeg.deleteFile(mp4Name),
        ]);
      }
      setBusy("MP4をZIPにまとめています…");
      const body = await zip.generateAsync({ type: "blob" });
      download(`${name}_mp4.zip`, body, "application/zip");
    } finally {
      ffmpeg.terminate();
      setBusy("");
    }
  };
  const exportMovieZip = async (name: string) => {
    await prepareMediaImages(media);
    if (
      typeof VideoEncoder === "undefined" ||
      typeof AudioEncoder === "undefined" ||
      typeof VideoFrame === "undefined" ||
      typeof AudioData === "undefined"
    )
      return exportMovieZipWithFfmpeg(name);
    const videoCandidates = ["avc1.640028", "avc1.4d4028", "avc1.420028"],
      videoConfig = (
        await Promise.all(
          videoCandidates.map((codec) =>
            VideoEncoder.isConfigSupported({
              codec,
              width: 1920,
              height: 1080,
              bitrate: 6_000_000,
              framerate: FPS,
              avc: { format: "avc" },
            }),
          ),
        )
      ).find((result) => result.supported)?.config;
    if (!videoConfig) return exportMovieZipWithFfmpeg(name);
    const audioSampleRate = 48000,
      audioConfig: AudioEncoderConfig = {
        codec: "mp4a.40.2",
        sampleRate: audioSampleRate,
        numberOfChannels: 1,
        bitrate: 128000,
      },
      audioSupport = await AudioEncoder.isConfigSupported(audioConfig);
    if (!audioSupport.supported) return exportMovieZipWithFfmpeg(name);
    const { sampleRate, pcmSections, subtitleSections } = movieIncludeAudio
        ? await renderVoicevoxPcmSections()
        : renderSilentMovieSections(true),
      zip = new JSZip(),
      canvas = document.createElement("canvas");
    canvas.width = 1920;
    canvas.height = 1080;
    const ctx = canvas.getContext("2d", { alpha: false });
    if (!ctx) throw new Error("映像用Canvasを作成できませんでした。");
    const resample = (source: Float32Array) => {
        if (sampleRate === audioSampleRate) return source;
        const result = new Float32Array(
          Math.round((source.length / sampleRate) * audioSampleRate),
        );
        for (let i = 0; i < result.length; i++) {
          const sourcePosition = (i * sampleRate) / audioSampleRate,
            before = Math.min(source.length - 1, Math.floor(sourcePosition)),
            after = Math.min(source.length - 1, before + 1),
            ratio = sourcePosition - before;
          result[i] = source[before] * (1 - ratio) + source[after] * ratio;
        }
        return result;
      };
    const movieGroups = mediaExportGroups(mediaExportUnit);
    for (let groupIndex = 0; groupIndex < movieGroups.length; groupIndex++) {
      const group = movieGroups[groupIndex],
        groupFrames = group.indexes.reduce(
          (sum, index) => sum + sections[index].frames,
          0,
        );
      for (let attempt = 0; attempt < 2; attempt++) {
      const failure: { error: Error | null } = { error: null };
      const outputName = safe(group.name),
        target = new ArrayBufferTarget(),
        muxer = new Muxer({
          target,
          video: {
            codec: "avc",
            width: 1920,
            height: 1080,
            frameRate: FPS,
          },
          audio: {
            codec: "aac",
            numberOfChannels: 1,
            sampleRate: audioSampleRate,
          },
          fastStart: "in-memory",
        }),
        videoEncoder = new VideoEncoder({
          output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
          error: (error) => { failure.error = error; },
        }),
        audioEncoder = new AudioEncoder({
          output: (chunk, meta) => muxer.addAudioChunk(chunk, meta),
          error: (error) => { failure.error = error; },
        });
      try {
      videoEncoder.configure({ ...videoConfig, hardwareAcceleration: "prefer-software" });
      audioEncoder.configure(audioSupport.config ?? audioConfig);
      const drainQueue = async (encoder: VideoEncoder | AudioEncoder, limit: number) => {
        const started = performance.now();
        while (encoder.encodeQueueSize > limit) {
          if (failure.error) throw failure.error;
          if (encoder.state === "closed") throw new Error("映像・音声エンコーダーが停止しました。");
          if (performance.now() - started > 120_000) throw new Error("エンコード処理が応答しません。");
          await new Promise<void>((resolve) => window.setTimeout(resolve, 10));
        }
        if (failure.error) throw failure.error;
      };
      let groupFrame = 0;
      for (const sectionIndex of group.indexes) {
        const section = sections[sectionIndex];
        for (let frameIndex = 0; frameIndex < section.frames; frameIndex++) {
          setBusy(
            `MP4映像を生成中… ${outputName}（${groupIndex + 1} / ${movieGroups.length}）`,
          );

          await prepareMovieFrame(media,mediaCuts[sectionIndex].globalStart+frameIndex);
          drawMoviePreview(ctx, {media,frame:mediaCuts[sectionIndex].globalStart+frameIndex,cuts:mediaCuts,speakerColors,subtitleSections,showCutNumber:movieShowCutNumber,showTimecode:movieShowTimecode,dialogueBold:movieDialogueBold,showDialogueBoard:movieShowDialogueBoard,showSubtitles:movieShowSubtitles});
        const frame = new VideoFrame(canvas, {
          timestamp: Math.round((groupFrame / FPS) * 1_000_000),
          duration: Math.round(1_000_000 / FPS),
        });
        try { videoEncoder.encode(frame, {
          keyFrame: groupFrame === 0 || groupFrame % (FPS * 2) === 0,
        }); } finally { frame.close(); }
        await drainQueue(videoEncoder, 4);
          groupFrame++;
        }
      }
      await videoEncoder.flush();
      if (failure.error) throw failure.error;
      videoEncoder.close();
      const groupAudioLength = group.indexes.reduce(
          (sum, index) => sum + (pcmSections[index]?.length ?? 0),
          0,
        ),
        groupAudio = new Float32Array(groupAudioLength);
      let groupAudioPosition = 0;
      for (const sectionIndex of group.indexes) {
        const samples = pcmSections[sectionIndex] ?? new Float32Array();
        groupAudio.set(samples, groupAudioPosition);
        groupAudioPosition += samples.length;
      }
      const audio = resample(groupAudio),
        audioBlock = 1024;
      for (let offset = 0; offset < audio.length; offset += audioBlock) {
        const length = Math.min(audioBlock, audio.length - offset),
          data = audio.slice(offset, offset + length),
          audioData = new AudioData({
            format: "f32-planar",
            sampleRate: audioSampleRate,
            numberOfFrames: length,
            numberOfChannels: 1,
            timestamp: Math.round((offset / audioSampleRate) * 1_000_000),
            data,
          });
        try { audioEncoder.encode(audioData); } finally { audioData.close(); }
        await drainQueue(audioEncoder, 8);
      }
      await audioEncoder.flush();
      if (failure.error) throw failure.error;
      audioEncoder.close();
      muxer.finalize();
      zip.file(`${outputName}.mp4`, target.buffer);
      for (const sectionIndex of group.indexes)
        pcmSections[sectionIndex] = new Float32Array();
      break;
      } catch (error) {
        if (attempt === 1) {
          throw new Error(`${outputName}（${groupIndex + 1}/${movieGroups.length}、${groupFrames}コマ）のMP4生成に失敗しました。${failure.error?.message ?? (error instanceof Error ? error.message : String(error))}`);
        }
        setBusy(`${outputName} を再生成しています…`);
      } finally {
        if (videoEncoder.state !== "closed") videoEncoder.close();
        if (audioEncoder.state !== "closed") audioEncoder.close();
        await new Promise<void>((resolve) => window.setTimeout(resolve, 100));
      }
      }
    }
    setBusy("MP4をZIPにまとめています…");
    const body = await zip.generateAsync({ type: "blob" });
    download(`${name}_mp4.zip`, body, "application/zip");
    setBusy("");
  };
  const openExport = (kind: ExportKind) => {
    setExportKind(kind);
    setExportName(
      kind === "project"
        ? "storyboard_project"
        : kind === "xdts"
          ? "xdts_export"
          : kind === "storyboard" || kind === "storyboardSheet"
            ? "storyboard"
            : kind === "blender"
              ? "camera_info"
            : "script",
    );
    if (kind === "xdts")
      setSpeakerColors(
        Object.fromEntries(
          speakers.map((s, i) => [
            s,
            speakerColors[s] ?? colors[i % colors.length],
          ]),
        ),
      );
  };
  const runExport = async () => {
    const name = safe(exportName);
    setExportKind(null);
    if (exportKind === "project")
      await saveToChosenLocation(
        `${name}.ssp.json`,
        project(),
        "application/json",
      );
    else if (exportKind === "pdf") await exportPdf();
    else if (exportKind === "xdts") await exportXdtsNamed();
    else if (exportKind === "storyboard") await exportStoryboard();
    else if (exportKind === "storyboardSheet") await exportStoryboardSheet(name);
    else if (exportKind === "srt") download(`${name}.srt`, srt());
    else if (exportKind === "voicevox")
      download(`${name}.csv`, "\ufeff" + voicevox(), "text/csv;charset=utf-8");
    else if (exportKind === "spreadsheet") await exportSpreadsheet(name);
    else if (exportKind === "blender") await exportBlenderCameraInfo(name);
    else if (exportKind === "wav") {
      try {
        await exportVoicevoxWav(name);
      } catch (error) {
        setBusy("");
        window.alert(
          error instanceof Error ? error.message : "WAV書き出しに失敗しました。",
        );
      }
    } else if (exportKind === "movie") {
      try {
        await exportMovieZip(name);
      } catch (error) {
        setBusy("");
        const detail =
          error instanceof Error
            ? error.message
            : typeof error === "string"
              ? error
              : error instanceof Event
                ? `${error.type}（ブラウザ内のMP4エンジンでエラーが発生しました）`
                : String(error);
        window.alert(detail || "MP4書き出しに失敗しました。");
      }
    }
  };

  const captureDialogueStarts = () => {
    const starts:Record<string,number>={...media.dialogueStarts};
    const measured=measuredDialogueRef.current;
    const measuredReady=moviePreviewAudio&&measured?.signature===timingSignature;
    const timingsReady=moviePreviewAudio&&measuredDialogueTiming?.signature===timingSignature;
    const silent=measuredReady&&timingsReady?null:renderSilentMovieSections();
    const timings=timingsReady?measuredDialogueTiming!.timings:silent!.dialogueTimings;
    timings.forEach(cue=>{starts[cue.key]=Math.min(starts[cue.key]??Infinity,cue.startFrame);});
    const subtitleSections=measuredReady?measured!.subtitleSections:silent!.subtitleSections;
    subtitleSections.forEach((cues,index)=>cues.forEach(cue=>{if(cue.key)starts[cue.key]=Math.min(starts[cue.key]??Infinity,mediaCuts[index].globalStart+cue.startFrame);}));
    return starts;
  };
  const handleStoryboardTextEdit = (edit: StoryboardTextEdit) => {
    const cut=mediaCuts.find(item=>item.id===edit.cutId);if(!cut)return;
    const result=replaceScriptCutText({action,dialogue,sceneText,cuts,sceneDividers,partDividers},cut,edit,captureDialogueStarts(),media.dialogueBoardPositions,media.dialogueDurations);
    if(!result)return;
    window.dispatchEvent(new Event('sso:movie-stop'));
    historyGroupRef.current=null;boundaryRetimeBase.current=null;
    setAction(result.action);setDialogue(result.dialogue);setSceneText(result.sceneText);
    setCuts(result.cuts);setSceneDividers(result.sceneDividers);setPartDividers(result.partDividers);
    updateMedia(current=>({...current,dialogueStarts:result.dialogueStarts,dialogueBoardPositions:result.dialogueBoardPositions,dialogueDurations:result.dialogueDurations}));
  };
  const handleTimelineEdit = (edit: TimelineEdit) => {
    window.dispatchEvent(new Event('sso:movie-stop'));
    if (edit.type === 'edit-frame') {
      const cues = moviePreviewAudio && measuredDialogueTiming?.signature === timingSignature
        ? measuredDialogueTiming.timings : renderSilentMovieSections().dialogueTimings;
      const next = spliceTimelineFrame(mediaRef.current, mediaCuts, edit.frame, edit.delta, edit.includeDialogue, cues);
      if (next !== mediaRef.current) {
        historyGroupRef.current = null;
        boundaryRetimeBase.current = null;
        skipNextRetime.current = true;
        updateMedia(next);
      }
      return;
    }
    if (edit.type === 'set-dialogue-duration') {
      historyGroupRef.current = null;
      updateMedia(current => ({
        ...current,
        dialogueDurations: { ...current.dialogueDurations, [edit.key]: Math.max(1, Math.round(edit.duration)) },
      }));
      return;
    }
    if(edit.type==='split-image'){historyGroupRef.current=null;updateMedia(current=>splitImageClip(current,edit.clipId,edit.frame));return;}
    if(edit.type==='move-cut') {
      const moving=mediaCuts.find(cut=>cut.id===edit.cutId);if(!moving)return;
      const locked=media.clips.some(clip=>(clip.cutGroupId?clip.cutGroupId===moving.id:clip.start<moving.globalStart+moving.frames&&clip.start+clip.duration>moving.globalStart)&&media.layers.find(layer=>layer.id===clip.layerId)?.locked);
      if(locked)return;
      const result=reorderScriptCut({action,dialogue,sceneText,firstCutName,firstCutTrimRows:media.firstCutTrimRows,cuts,sceneDividers,partDividers},mediaCuts,edit.cutId,edit.targetIndex);
      if(!result)return;
      historyGroupRef.current=null;boundaryRetimeBase.current=null;skipNextRetime.current=true;
      const next=reorderCutMedia({...mediaRef.current,dialogueStarts:captureDialogueStarts()},mediaCuts,result.orderedIds,result.cutIdMap,result.rowMap);
      setAction(result.action);setDialogue(result.dialogue);setSceneText(result.sceneText);setFirstCutName(result.firstCutName);setCuts(result.cuts);setSceneDividers(result.sceneDividers);setPartDividers(result.partDividers);
      setSelectedCutIds(new Set());setEditingDurationId(null);setEditingCutNameId(null);
      updateMedia({...next,firstCutTrimRows:result.firstCutTrimRows});return;
    }
    if(edit.type==='move-cut-images') {
      updateMedia(current=>moveCutImages(current,mediaCuts,edit.cutId,edit.frame));
      return;
    }
    if(edit.type==='insert-images') {
      const assets=edit.sourceClip?edit.assets.map(asset=>({...asset,id:crypto.randomUUID(),name:asset.name+' コピー'})):edit.assets;
      updateMedia(current=>insertTimelineImages(current,mediaCuts,assets,edit.layerId,edit.frame,edit.sourceClip));
      return;
    }
    if(edit.type==='move-dialogue') {
      const frame=Math.max(0,Math.min(total-1,Math.round(edit.frame))),match=edit.key.match(/^row-(\d+)$/);
      const destination=mediaCuts.find(c=>frame>=c.globalStart&&frame<c.globalStart+c.frames);
      const sourceRow=match?Number(match[1]):-1;
      const row=destination?Math.min(destination.end-1,Math.max(destination.start,Math.floor(destination.start+(destination.end-destination.start)*(frame-destination.globalStart)/Math.max(1,destination.frames)))):sourceRow;
      if(sourceRow>=0&&row>=0&&row!==sourceRow&&dialogueLines[sourceRow]?.trim()) {
        const body=dialogueLines[sourceRow],rows=[...dialogueLines],left=[...actionLines];rows[sourceRow]='';
        const insert=!!rows[row]?.trim();
        if(insert){rows.splice(row,0,body);while(left.length<row)left.push('');left.splice(row,0,'');}
        else {while(rows.length<=row)rows.push('');rows[row]=body;}
        const starts:Record<string,number>={};
        (moviePreviewAudio&&measuredDialogueRef.current?.signature===timingSignature?measuredDialogueRef.current.subtitleSections:renderSilentMovieSections().subtitleSections).forEach((cues,cutIndex)=>cues.forEach(cue=>{
          if(!cue.key)return;const found=cue.key.match(/^row-(\d+)$/);let key=cue.key;
          if(found){const oldRow=Number(found[1]);key='row-'+(oldRow===sourceRow?row:oldRow+(insert&&oldRow>=row?1:0));}
          starts[key]=Math.min(starts[key]??Infinity,cue.key===edit.key?frame:mediaCuts[cutIndex].globalStart+cue.startFrame);
        }));
        setDialogue(rows.join('\n'));if(insert){setAction(left.join('\n'));setCuts(value=>value.map(c=>c.line>row||(c.line===row&&c.id!==destination?.id)?{...c,line:c.line+1}:c));setSceneDividers(value=>value.map(c=>c.line>=row?{...c,line:c.line+1}:c));setPartDividers(value=>value.map(c=>c.line>=row?{...c,line:c.line+1}:c));}
        skipNextRetime.current=true;
        updateMedia(current=>({...current,dialogueStarts:starts,dialogueBoardPositions:remapDialogueRows(current.dialogueBoardPositions, oldRow => oldRow === sourceRow ? row : oldRow + Number(insert && oldRow >= row)),dialogueDurations:remapDialogueRows(current.dialogueDurations, oldRow => oldRow === sourceRow ? row : oldRow + Number(insert && oldRow >= row)),cutDurations:Object.fromEntries(mediaCuts.map(c=>[c.id,c.frames]))}));
      } else updateMedia(current=>({...current,dialogueStarts:{...current.dialogueStarts,[edit.key]:frame}}));
      return;
    }
    if(edit.type==='set-duration') {
      updateMedia(current=>({...current,cutDurations:{...current.cutDurations,[edit.cutId]:Math.max(1,Math.round(edit.frames))}}));return;
    }
    if(edit.type==='move-boundary') {
      // Always retime from the start of this drag so one-frame moves cannot accumulate rounding errors.
      if(!edit.gestureId||boundaryRetimeBase.current?.id!==edit.gestureId)boundaryRetimeBase.current={id:edit.gestureId??'',cuts:mediaCuts,media:{...mediaRef.current,dialogueStarts:captureDialogueStarts()}};
      const baseline=boundaryRetimeBase.current!;
      const index=baseline.cuts.findIndex(c=>c.id===edit.cutId),cut=baseline.cuts[index];if(!cut)return;
      const next=baseline.cuts[index+1],end=Math.max(cut.globalStart+1,Math.min(next?next.globalStart+next.frames-1:Number.MAX_SAFE_INTEGER,Math.round(edit.frame)));
      const durations={...baseline.media.cutDurations,[cut.id]:end-cut.globalStart};
      if(next)durations[next.id]=next.globalStart+next.frames-end;
      const timed=retimeMedia(baseline.media,baseline.cuts,cutsWithDurations(baseline.cuts,durations));
      skipNextRetime.current=true;
      updateMedia(current=>({...current,cutDurations:durations,clips:timed.clips,dialogueStarts:timed.dialogueStarts,cutImageStarts:timed.cutImageStarts,cutCameras:timed.cutCameras,layerCameras:timed.layerCameras,previewFrame:timed.previewFrame}));return;
    }
    const frame=Math.round(edit.frame),index=mediaCuts.findIndex(c=>frame>c.globalStart&&frame<c.globalStart+c.frames);
    if(index<0)return;
    historyGroupRef.current=null;
    const current=mediaCuts[index],newId=crypto.randomUUID();
    let row=Math.round(current.start+(current.end-current.start)*(frame-current.globalStart)/Math.max(1,current.frames));
    let nextCuts=cuts.map(c=>({...c})),nextAction=action,nextDialogue=dialogue;
    const insert=row<=current.start||row>=current.end;
    if(insert) {
      row=Math.min(lines,Math.max(current.start+1,row));
      const add=(text:string)=>{const rows=text.split('\n');while(rows.length<row)rows.push('');rows.splice(row,0,'');return rows.join('\n');};
      nextAction=add(action);nextDialogue=add(dialogue);
      nextCuts=nextCuts.map(c=>c.line>=row?{...c,line:c.line+1}:c);
      setAction(nextAction);setDialogue(nextDialogue);
      setSceneDividers(value=>value.map(c=>c.line>=row?{...c,line:c.line+1}:c));
      setPartDividers(value=>value.map(c=>c.line>=row?{...c,line:c.line+1}:c));
    }
    nextCuts.push({id:newId,name:'',line:row,trimRows:0});
    nextCuts.sort((a,b)=>a.line-b.line);nextCuts=nextCuts.map((c,i)=>({...c,name:String(i+2)}));
    const starts:Record<string,number>={};
    renderSilentMovieSections().subtitleSections.forEach((cues,cutIndex)=>cues.forEach(cue=>{if(!cue.key)return;const match=cue.key.match(/^row-(\d+)$/);const key=match&&insert&&Number(match[1])>=row?'row-'+(Number(match[1])+1):cue.key; starts[key]=Math.min(starts[key]??Infinity,mediaCuts[cutIndex].globalStart+cue.startFrame);}));
    skipNextRetime.current=true;
    setFirstCutName('1');setCuts(nextCuts);
    updateMedia(value=>({...splitMediaAtCut(value,mediaCuts,frame,newId),dialogueStarts:starts,dialogueBoardPositions:insert ? remapDialogueRows(value.dialogueBoardPositions, oldRow => oldRow >= row ? oldRow + 1 : oldRow) : value.dialogueBoardPositions,dialogueDurations:insert ? remapDialogueRows(value.dialogueDurations, oldRow => oldRow >= row ? oldRow + 1 : oldRow) : value.dialogueDurations,cutDurations:{...value.cutDurations,[current.id]:frame-current.globalStart,[newId]:current.globalStart+current.frames-frame}}));
  };
  const alignDurations = () => updateMedia(current=>({...current,cutDurations:Object.fromEntries(mediaCuts.map(cut=>[cut.id,Math.max(6,roundToSix(cut.frames))]))}));

  const updateDrawing = (target: DrawingTarget, asset: MediaAsset) => {
    updateMedia(current => {
      const existing=target.clipId?current.clips.find(clip=>clip.id===target.clipId):current.clips.find(clip=>clip.assetId===asset.id);
      if(current.assets.find(item=>item.id===(target.assetId??existing?.assetId))?.kind==='video')return current;
      // A stale editor callback must not recreate a clip that the user just removed.
      if(target.clipId&&!existing)return current;
      const assets=current.assets.some(item=>item.id===asset.id)?current.assets.map(item=>item.id===asset.id?asset:item):[...current.assets,asset];
      if(target.panelId)return {...current,assets,panels:current.panels.map(panel=>panel.id===target.panelId?{...panel,assetIds:target.assetId?panel.assetIds:[...panel.assetIds,asset.id]}:panel)};
      if(existing)return {...current,assets,clips:existing.assetId===asset.id?current.clips:current.clips.map(clip=>clip.id===existing.id?{...clip,assetId:asset.id}:clip)};
      return insertTimelineImages(current,mediaCuts,[asset],target.layerId??current.layers[0].id,target.frame??current.previewFrame);
    });
  };
  const saveDrawing = (asset: MediaAsset) => {
    if(drawingTarget)updateDrawing(drawingTarget,asset);
    setDrawingTarget(null);
  };
  const handleDesktopHistory = (event: React.KeyboardEvent | KeyboardEvent) => {
    const target=eventElement(event);
    if (drawingTarget || (target?.closest('[data-drawing-inline]') && !target.closest('[data-drawing-camera-active="true"]'))) return;
    handleHistoryKeyDown(event);
  };
  useEffect(()=>{
    const listener=(event:KeyboardEvent)=>{
      if(eventElement(event)?.closest('main.app-shell'))return;
      handleDesktopHistory(event);
    };
    window.addEventListener('keydown',listener);
    return ()=>window.removeEventListener('keydown',listener);
  });
  const [hideStructure, setHideStructure] = useState(false);
  useEffect(()=>{
    // Keep both text columns usable on portrait tablets and in split view.
    const narrow = matchMedia('(max-width:900px)');
    const sync = ()=>setHideStructure(narrow.matches);
    sync(); narrow.addEventListener('change',sync);
    return ()=>narrow.removeEventListener('change',sync);
  },[]);
  const [menu, setMenu] = useState<'file'|'export'|null>(null);
  const relinkInput = useRef<HTMLInputElement>(null);
  const relinkTarget = useRef<MediaAsset | null>(null);
  const videos = media.assets.filter(asset => asset.kind==='video' && media.clips.some(clip=>clip.assetId===asset.id));
  const missingLinks = videos.filter(asset => !hasVideoLink(asset)).length;
  async function relinkVideo(file?: File) {
    const target = relinkTarget.current;
    if (!file || !target) return;
    window.dispatchEvent(new Event('sso:movie-stop'));
    try {
      const next = await videoFileToAsset(file);
      updateMedia(current=>({...current,assets:current.assets.map(asset=>
        asset.kind==='video' && asset.linkPath===target.linkPath ? {...next,id:asset.id} : asset)}));
      window.dispatchEvent(new Event('sso:video-linked'));
    } catch(error) {
      window.alert(error instanceof Error ? error.message : '動画を開けませんでした。');
    }
  }
  const menuBar = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const outside = (e: Event) => { if (!menuBar.current?.contains(e.target as Node)) setMenu(null); };
    function shortcut(e: KeyboardEvent) {
      if (e.key === 'Escape') setMenu(null);
      if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey || e.isComposing || e.repeat || e.defaultPrevented) return;
      if (document.querySelector('.modal-backdrop,.busy')) return;
      const key = e.key.toLowerCase();
      if (key !== 's' && key !== 'o') return;
      e.preventDefault();
      setMenu(null);
      if (key === 's') openExport('project');
      else fileRef.current?.click();
    }
    document.addEventListener('pointerdown', outside);
    window.addEventListener('keydown', shortcut);
    return () => {
      document.removeEventListener('pointerdown', outside);
      window.removeEventListener('keydown', shortcut);
    };
  });
  const clearDrag = () => {
    setDragId(null); setResizeId(null); setSceneDragId(null); setPartDragId(null);
    setSceneWidthDragging(false); setSplitDragging(false);
  };
  const storyboardRowHeight=Math.max(storyBlockHeight,Math.ceil(storyFontSize*1.55)+32);
  const storyboardExportPixels=(80+(storyShowCut?Math.max(92,storyFontSize*3.6):0)+storyboardImageColumnWidth(storyboardRowHeight)+storyBlockWidth*(includeAction?2:1)+(storyShowDuration?Math.max(124,storyFontSize*5):0))*(176+storyboardRowHeight*gridCount);
  const silentPreview=useMemo(()=>renderSilentMovieSections(),[sections,dialogue,cps,media.dialogueStarts,media.dialogueDurations]);
  const silentPreviewCues=silentPreview.subtitleSections;
  const overflowRanges=useMemo(()=>dialogueOverflowRanges(dialogue,mediaCuts,moviePreviewAudio&&measuredDialogueTiming?.signature===timingSignature?measuredDialogueTiming.timings:silentPreview.dialogueTimings,text=>readingFrames(text,cps)),[dialogue,mediaCuts,moviePreviewAudio,measuredDialogueTiming,timingSignature,silentPreview.dialogueTimings,cps]);
  const highlightedDialogue=useMemo(()=>{let offset=0;const nodes=[];for(const range of overflowRanges){nodes.push(<span key={'text-'+offset}>{dialogue.slice(offset,range.start)}</span>);nodes.push(<span className="dialogue-overflow-chars" data-dialogue-overflow-row={range.row} data-start={range.start} data-end={range.end} key={'overflow-'+range.start}>{dialogue.slice(range.start,range.end)}</span>);offset=range.end;}nodes.push(<span key={'text-'+offset}>{dialogue.slice(offset)}</span>);return nodes;},[dialogue,overflowRanges]);

  return (
    <main
      data-mode={media.mode}
      className="app-shell"
      style={
        {
          "--left-col": `${split}fr`,
          "--right-col": `${100 - split}fr`,
        } as React.CSSProperties
      }
      onPointerMove={(e) => {
        dragMove(e);
        moveSceneDivider(e);
        movePartDivider(e);
        resizeSceneColumn(e);
        resizeColumns(e);
      }}
      onPointerUp={clearDrag}
      onPointerCancel={clearDrag}
      onKeyDownCapture={handleDesktopHistory}
      onDragEnter={(e) => {
        if (media.mode === "scenario" && hasDraggedFiles(e)) {
          e.preventDefault();
          setFileDragActive(true);
        }
      }}
      onDragOver={event=>{if(media.mode==='scenario')handleFileDragOver(event);}}
      onDragLeave={(e) => {
        if (
          hasDraggedFiles(e) &&
          !e.currentTarget.contains(e.relatedTarget as Node | null)
        )
          setFileDragActive(false);
      }}
      onDrop={event=>{if(media.mode==='scenario')handleFileDrop(event);}}
    >
      {fileDragActive && (
        <div className="file-drop-overlay" aria-hidden="true">
          <div>
            <strong>ファイルをここにドロップ</strong>
            <span>TXT・Word・PDF・SSP JSON</span>
          </div>
        </div>
      )}
      <header className="desktop-modebar">
        <div className="web-menu-bar" ref={menuBar}>
          <button aria-expanded={menu==='file'} onClick={()=>setMenu(menu==='file'?null:'file')}>ファイル{missingLinks>0?'（再リンク '+missingLinks+'）':''} ▾</button>
          <input hidden ref={relinkInput} type="file" accept="video/*,.mov,.mkv,.avi" onChange={event=>{
            void relinkVideo(event.target.files?.[0]); event.target.value='';
          }}/>
          <button aria-expanded={menu==='export'} onClick={()=>setMenu(menu==='export'?null:'export')}>保存・書き出し ▾</button>
          <button aria-label="元に戻す" title="元に戻す" onClick={()=>applyHistory(historyIndexRef.current-1)}>↶</button>
          <button aria-label="やり直す" title="やり直す" onClick={()=>applyHistory(historyIndexRef.current+1)}>↷</button>
          {menu && <div className="web-menu" onClick={()=>setMenu(null)}>
            {menu==='file' ? <>
              <button onClick={()=>fileRef.current?.click()}>読み込む…</button>
              {videos.map(asset=><button key={asset.id} onClick={()=>{
                relinkTarget.current=asset; relinkInput.current?.click();
              }}>{hasVideoLink(asset)?'動画を差し替え':'動画を再リンク'} · {asset.name}</button>)}
              <button onClick={()=>setImportSettingsOpen(true)}>読み込み設定…</button>
              <button onClick={()=>openExport('project')}>作業データを保存…</button>
              <button onClick={()=>setPlaybackOpen(true)}>音声・再生設定…</button>
              <button onClick={()=>media.mode==='movie'?window.dispatchEvent(new Event('sso:movie-play')):void toggleSpeech()}>再生・停止</button>
              <a href={(process.env.NEXT_PUBLIC_BASE_PATH??'')+'/THIRD_PARTY_LICENSES.md'} target="_blank" rel="noopener noreferrer">第三者ライセンス</a>
            </> : exportOptions.map(([kind,label])=><button key={kind} onClick={()=>openExport(kind)}>{label}</button>)}
          </div>}
        </div>
        <nav className="desktop-mode-tabs" role="tablist" aria-label="編集モード">
          {([['scenario','シナリオモード'],['storyboard','コンテモード'],['movie','ムービーモード']] as const).map(([value,label])=><button key={value} role="tab" aria-selected={media.mode===value} onClick={()=>setMedia(current=>({...current,mode:value}))}>{label}</button>)}
        </nav>
        {media.mode==='movie'&&<label className="desktop-workspace-lock" title="チェックすると現在の配置を保存して固定します。起動時はオフです。"><input type="checkbox" checked={workspaceLocked} onChange={event=>setWorkspaceLocked(event.target.checked)} />ワークスペースを固定</label>}
        <span className="desktop-mode-summary">{sections.length} カット · {runtime(total)} · 24fps</span>
        <input ref={fileRef} hidden type="file" accept=".txt,.md,.json,.ssp.json,.docx,.pdf" onChange={event=>{void importFile(event.target.files?.[0]);event.currentTarget.value='';}} />
      </header>
      <section className="controlbar">
        <div className="structure-tabs control-structure-tabs" role="tablist" aria-label="シーン・パート表示">
          <button aria-pressed={hideStructure} className={hideStructure?'active':''} onClick={()=>setHideStructure(value=>!value)}>本文のみ</button>
          <button className={!hideStructure && structureView === "scene" ? "active" : ""} onClick={() => {setHideStructure(false); setStructureView("scene");}}>パート</button>
          <button className={!hideStructure && structureView === "part" ? "active" : ""} onClick={() => {setHideStructure(false); setStructureView("part");}}>シーン</button>
          <button className={!hideStructure && structureView === "both" ? "active" : ""} onClick={() => {setHideStructure(false); setStructureView("both");}}>同時</button>
        </div>
        <div className="summary">
          <strong>{sections.length}</strong>
          <span>カット</span>
          <label className="normalize-inline">
            <input type="checkbox" checked={autoNormalize} onChange={(e) => {
              setAutoNormalize(e.target.checked);
              if (e.target.checked) normalize();
            }} />
            番号を正規化
          </label>
          <button disabled={!cuts.some(c=>selectedCutIds.has(c.id))} onClick={()=>{
            const cut=cuts.find(c=>selectedCutIds.has(c.id));
            if(cut)startDurationEdit(cut,sections.find(section=>section.end===cut.line)?.frames??0);
          }}>尺を編集</button>
          <button disabled={!cuts.some(c=>selectedCutIds.has(c.id))} onClick={()=>{
            setCuts(current=>current.filter(c=>!selectedCutIds.has(c.id))); setSelectedCutIds(new Set());
          }}>選択した区切りを削除</button>
          <button onClick={alignDurations} title="各カットの尺を6コマ単位で切り上げます（24fps）">尺をそろえる</button>
          <i />
          <strong>
            {formatDisplayedDuration(total)}
          </strong>
          <span>総尺 · {runtime(total)}</span>
        </div>
        <label>
          尺表示
          <select
            value={mode}
            onChange={(e) =>
              setMode(e.target.value as "frames" | "frameCount" | "seconds")
            }
          >
            <option value="frames">24f 秒＋コマ</option>
            <option value="frameCount">24f コマのみ</option>
            <option value="seconds">秒</option>
          </select>
        </label>
        <label>
          発話速度（24f／音）
          <input
            className="speech-speed-slider"
            type="range"
            min="1.5"
            max="6"
            step="0.1"
            value={(FPS / cps).toFixed(1)}
            onChange={(e) => setCps(FPS / Number(e.target.value))}
          />
          <b>
            {Math.floor(FPS / cps / FPS)}+
            {((FPS / cps) % FPS).toFixed(1)}
          </b>
          <span>秒＋コマ／音</span>
        </label>
        <button className="speech-button" onClick={toggleSpeech}>
          {speaking ? "■ 音声停止" : "▶ セリフ再生"}
        </button>
        <button className="speech-button" onClick={() => setPlaybackOpen(true)}>
          再生設定
        </button>
        <label>
          文字
          <input
            type="range"
            min="12"
            max="26"
            value={fontSize}
            onChange={(e) => setFontSize(+e.target.value)}
          />
          <b>{fontSize}</b>
          <span>px</span>
        </label>
      </section>
      <section className={`playback-timecode${speaking ? " is-playing" : ""}`}>
        <span>全体 {timecode(playbackFrame)} / {timecode(total)}</span>
        <span className="playback-cut-number">
          CUT {playbackSection?.name ?? "-"}
        </span>
        <span className="playback-cut-timecode">
          {timecode(playbackCutFrame)} / {timecode(playbackSection?.frames ?? 0)}
        </span>
      </section>
      {media.mode==='storyboard' && <StoryboardMode cuts={mediaCuts} media={media} onChange={updateMedia} onDraw={setDrawingTarget} onTimelineEdit={handleTimelineEdit} onEditText={handleStoryboardTextEdit} textByCut={storyboardTextByCut} layoutOptions={{fontSize:storyFontSize,showCut:storyShowCut,showDuration:storyShowDuration,includeAction,blockWidth:storyBlockWidth,blockHeight:storyBlockHeight}} />}
      {media.mode==='movie' && <MovieMode workspaceLocked={workspaceLocked} onProjectHistory={direction=>applyHistory(historyIndexRef.current+direction)} cuts={mediaCuts} media={media} onChange={updateMedia} onDraw={setDrawingTarget} onDrawingChange={updateDrawing} onTimelineEdit={handleTimelineEdit} onRenderAudio={async()=>moviePreviewAudio?await renderVoicevoxPcmSections():renderSilentMovieSections()} subtitleSections={silentPreviewCues} audioEnabled={moviePreviewAudio} onAudioEnabledChange={setMoviePreviewAudio} audioSettingsKey={JSON.stringify({voicevoxUrl,voicevoxSpeakerStyles,speakerPitch,playbackRate,syncPlaybackRate,cps,dialogueStarts:media.dialogueStarts})} speakerColors={speakerColors} showCutNumber={movieShowCutNumber} showTimecode={movieShowTimecode} dialogueBold={movieDialogueBold} showDialogueBoard={movieShowDialogueBoard} showSubtitles={movieShowSubtitles} onOverlayVisibilityChange={patch=>{if(patch.showDialogueBoard!==undefined)setMovieShowDialogueBoard(patch.showDialogueBoard);if(patch.showSubtitles!==undefined)setMovieShowSubtitles(patch.showSubtitles);if(patch.showCutNumber!==undefined)setMovieShowCutNumber(patch.showCutNumber);if(patch.showTimecode!==undefined)setMovieShowTimecode(patch.showTimecode);}} />}
      <section
        hidden={media.mode!=='scenario'}
        data-text-only={hideStructure}
        ref={workspaceRef}
        className={`workspace ${dragId || resizeId || sceneDragId || partDragId || sceneWidthDragging || splitDragging ? "is-dragging" : ""}`}
        style={
          {
            "--editor-font": `${fontSize}px`,
            "--editor-lines": lines,
            "--scene-lines": sceneDisplayLines,
            "--scene-width": `${sceneWidth * (structureView === "both" ? 2 : 1)}px`,
            "--structure-panel-width": `${sceneWidth}px`,
          } as React.CSSProperties
        }
      >
        <div
          ref={structurePanelsRef}
          className={`structure-panels ${structureView === "both" ? "show-both" : "show-single"}`}
        >
        {structureView !== "part" && (
        <div
          ref={scenePanelRef}
          className="scene-panel editor-panel"
          onDoubleClick={(e) => {
            if ((e.target as HTMLElement).closest(".scene-divider")) return;
            const rect = e.currentTarget.getBoundingClientRect(),
              maxRow = Math.max(
                sceneDisplayLines - 1,
                Math.floor((rect.height - 42) / (fontSize * 1.55)) - 1,
              ),
              row = Math.max(
                0,
                Math.min(
                  maxRow,
                  Math.floor((e.clientY - rect.top - 42) / (fontSize * 1.55)),
                ),
              );
            addSceneDivider(row);
          }}
        >
          <div className="panel-head">
            <b>パート</b>
            <button className="web-divider-add" aria-label="パートを追加" onClick={()=>addSceneDivider(nextDividerLine(sceneDividers))}>＋</button>
          </div>
          <div className="scene-tints" aria-hidden="true">
            {sceneDividers.map((divider, index) => {
              const nextLine =
                sceneDividers[index + 1]?.line ?? sceneDisplayLines;
              return (
                <i
                  key={divider.id}
                  style={{
                    top: `calc(${divider.line} * var(--editor-font) * 1.55)`,
                    height: `calc(${Math.max(1, nextLine - divider.line)} * var(--editor-font) * 1.55)`,
                    backgroundColor: `${divider.color}18`,
                  }}
                />
              );
            })}
          </div>
          {!sceneDividers.length && (
            <p className="scene-empty-hint">
              ダブルクリックで追加
            </p>
          )}
          {sceneDividers.map((divider, index) => {
            const nextLine =
              sceneDividers[index + 1]?.line ?? sceneDisplayLines;
            return (
              <textarea
                key={`${divider.id}-text`}
                className="scene-section-editor"
                wrap="off"
                spellCheck={false}
                value={divider.text}
                style={{
                  top: `calc(42px + ${divider.line} * var(--editor-font) * 1.55 + 20px)`,
                  height: `max(24px, calc(${Math.max(1, nextLine - divider.line)} * var(--editor-font) * 1.55 - 20px))`,
                }}
                onChange={(e) =>
                  setSceneDividers((current) =>
                    current.map((item) =>
                      item.id === divider.id
                        ? { ...item, text: e.target.value }
                        : item,
                    ),
                  )
                }
              />
            );
          })}
          {sceneDividers.map((divider, index) => {
            const nextLine = sceneDividers[index + 1]?.line ?? sceneDisplayLines;
            return (
              <div
                key={divider.id}
                role="button"
                tabIndex={0}
                className="scene-divider"
                title="ドラッグで移動・右クリックで色変更"
                style={{
                  top: `calc(42px + ${divider.line} * var(--editor-font) * 1.55)`,
                  backgroundColor: divider.color,
                }}
                onPointerDown={(e) => beginSceneDrag(e, divider.id)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  setSceneDragId(null);
                  e.currentTarget
                    .querySelector<HTMLInputElement>('input[type="color"]')
                    ?.click();
                }}
              >
              <span className="scene-label">PART {String(index + 1).padStart(2, "0")}</span>
              <span className="scene-duration">
                {formatDisplayedDuration(sceneDuration(divider.line, nextLine))}
              </span>
              <button
                type="button"
                className="scene-delete-button"
                title="パートを削除"
                aria-label="パートを削除"
                onPointerDown={(e) => e.stopPropagation()}
                onContextMenu={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  setSceneDividers((current) =>
                    current.filter((item) => item.id !== divider.id),
                  );
                }}
              >
                ×
              </button>
              <input
                type="color"
                onPointerDown={e=>e.stopPropagation()}
                value={divider.color}
                onClick={(e) => e.stopPropagation()}
                onChange={(e) =>
                  setSceneDividers((current) =>
                    current.map((item) =>
                      item.id === divider.id
                        ? { ...item, color: e.target.value }
                        : item,
                    ),
                  )
                }
              />
              </div>
            );
          })}
        </div>
        )}
        {structureView !== "scene" && (
        <div
          ref={partPanelRef}
          className="scene-panel part-panel editor-panel"
          onDoubleClick={(e) => {
            if ((e.target as HTMLElement).closest(".scene-divider")) return;
            const rect = e.currentTarget.getBoundingClientRect(),
              maxRow = Math.max(
                sceneDisplayLines - 1,
                Math.floor((rect.height - 42) / (fontSize * 1.55)) - 1,
              ),
              row = Math.max(
                0,
                Math.min(
                  maxRow,
                  Math.floor((e.clientY - rect.top - 42) / (fontSize * 1.55)),
                ),
              );
            addPartDivider(row);
          }}
        >
          <div className="panel-head">
            <b>シーン</b>
            <button className="web-divider-add" aria-label="シーンを追加" onClick={()=>addPartDivider(nextDividerLine(partDividers))}>＋</button>
          </div>
          <div className="scene-tints" aria-hidden="true">
            {partDividers.map((divider, index) => {
              const nextLine = partDividers[index + 1]?.line ?? sceneDisplayLines;
              return (
                <i
                  key={divider.id}
                  style={{
                    top: `calc(${divider.line} * var(--editor-font) * 1.55)`,
                    height: `calc(${Math.max(1, nextLine - divider.line)} * var(--editor-font) * 1.55)`,
                    backgroundColor: `${divider.color}18`,
                  }}
                />
              );
            })}
          </div>
          {!partDividers.length && (
            <p className="scene-empty-hint">ダブルクリックで追加</p>
          )}
          {partDividers.map((divider, index) => {
            const nextLine = partDividers[index + 1]?.line ?? sceneDisplayLines;
            return (
              <textarea
                key={`${divider.id}-text`}
                className="scene-section-editor"
                wrap="off"
                spellCheck={false}
                value={divider.text}
                style={{
                  top: `calc(42px + ${divider.line} * var(--editor-font) * 1.55 + 20px)`,
                  height: `max(24px, calc(${Math.max(1, nextLine - divider.line)} * var(--editor-font) * 1.55 - 20px))`,
                }}
                onChange={(e) =>
                  setPartDividers((current) =>
                    current.map((item) =>
                      item.id === divider.id ? { ...item, text: e.target.value } : item,
                    ),
                  )
                }
              />
            );
          })}
          {partDividers.map((divider, index) => {
            const nextLine = partDividers[index + 1]?.line ?? sceneDisplayLines;
            return (
            <div
              key={divider.id}
              role="button"
              tabIndex={0}
              className="scene-divider part-divider"
              title="ドラッグで移動・右クリックで色変更"
              style={{
                top: `calc(42px + ${divider.line} * var(--editor-font) * 1.55)`,
                backgroundColor: divider.color,
              }}
              onPointerDown={(e) => {
                e.preventDefault();
                e.stopPropagation();
                e.currentTarget.setPointerCapture(e.pointerId);
                setPartDragId(divider.id);
              }}
              onContextMenu={(e) => {
                e.preventDefault();
                e.stopPropagation();
                setPartDragId(null);
                e.currentTarget.querySelector<HTMLInputElement>('input[type="color"]')?.click();
              }}
            >
              <span className="scene-label">SCENE {String(index + 1).padStart(2, "0")}</span>
              <span className="scene-duration">
                {formatDisplayedDuration(sceneDuration(divider.line, nextLine))}
              </span>
              <button
                type="button"
                className="scene-delete-button"
                title="シーンを削除"
                aria-label="シーンを削除"
                onPointerDown={(e) => e.stopPropagation()}
                onContextMenu={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  setPartDividers((current) =>
                    current.filter((item) => item.id !== divider.id),
                  );
                }}
              >
                ×
              </button>
              <input
                type="color"
                onPointerDown={e=>e.stopPropagation()}
                value={divider.color}
                onClick={(e) => e.stopPropagation()}
                onChange={(e) =>
                  setPartDividers((current) =>
                    current.map((item) =>
                      item.id === divider.id ? { ...item, color: e.target.value } : item,
                    ),
                  )
                }
              />
            </div>
            );
          })}
        </div>
        )}
        </div>
        <div
          className="scene-column-divider"
          role="separator"
          aria-label="シーン・パート欄の横幅を調整"
          aria-orientation="vertical"
          onPointerDown={(e) => {
            e.preventDefault();
            e.currentTarget.setPointerCapture(e.pointerId);
            setSceneWidthDragging(true);
          }}
        />
        <aside className="rail">
          <span>CUT</span>
          {Array.from({ length: lines }, (_, i) => {
            const section = sections.find((item) => item.start === i),
              cut = sortedCuts.find((item) => item.line === i),
              editId = i === 0 ? "first-cut" : cut?.id;
            return (
            <div key={i} className="rail-row">
              {section && editId && (
                editingCutNameId === editId ? (
                  <input
                    className="cut-name-input"
                    value={cutNameDraft}
                    autoFocus
                    onChange={(e) => setCutNameDraft(e.target.value)}
                    onBlur={commitCutName}
                    onPointerDown={(e) => e.stopPropagation()}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") commitCutName();
                      if (e.key === "Escape") setEditingCutNameId(null);
                    }}
                  />
                ) : (
                <button
                  className={`cut-badge ${
                    sortedCuts.some(
                      (item) => item.line === section.end && selectedCutIds.has(item.id),
                    )
                      ? "selected"
                      : ""
                  }`}
                  title="ドラッグで移動"
                  onPointerDown={(e) => {
                    const endingCut = sortedCuts.find((item) => item.line === section.end);
                    if (endingCut) beginDrag(e, endingCut.id);
                  }}
                  onDoubleClick={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    setDragId(null);
                    startCutNameEdit(editId, section.name);
                  }}
                  onClick={(e) => {
                    if (e.shiftKey) return;
                    const c = sortedCuts.find((x) => x.line === section.end);
                    if (c) setSelectedCutIds(new Set([c.id]));
                  }}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    const c = sortedCuts.find((x) => x.line === i);
                    if (c)
                      setCuts((value) => value.filter((x) => x.id !== c.id));
                  }}
                >
                  {section.name}
                </button>
                )
              )}
            </div>
            );
          })}
        </aside>
        <div className="editor-panel">
          <div className="panel-head">
            <b>ト書き</b>
            <span>ACTION / SCENE</span>
          </div>
          <textarea
            ref={actionRef}
            wrap="off"
            spellCheck={false}
            value={action}
            onChange={(e) =>
              sync("action", e.target.value, e.target.selectionStart)
            }
          />
        </div>
        <div
          className="column-divider"
          role="separator"
          aria-label="ト書きとセリフの幅を調整"
          aria-orientation="vertical"
          onPointerDown={(e) => {
            e.preventDefault();
            e.currentTarget.setPointerCapture(e.pointerId);
            setSplitDragging(true);
          }}
        />
        <div ref={cutLayerRef} className="cut-layer">
          <span className="cut-add-hint">クリックで追加</span>
          {Array.from({ length: lines }, (_, i) => (
            <div key={i} className="cut-row">
              {!sortedCuts.some((c) => c.line === i) && (
                <button
                  className="add-line"
                  onClick={() => addCut(i)}
                  title="カット区切りを追加"
                  aria-label="カット区切りを追加"
                >
                  ◀⊕
                </button>
              )}
            </div>
          ))}
        </div>
        <div className="editor-panel dialogue">
          <div className="dialogue-color-overlay" aria-hidden="true"><pre style={{transform:`translate(${-dialogueScroll.left}px,${-dialogueScroll.top}px)`}}>{highlightedDialogue}{"\n"}</pre></div>
          <div className="panel-head">
            <b>セリフ</b>
            <span>DIALOGUE · [話者]セリフ</span>
          </div>
          <textarea
            ref={dialogueRef}
            className={speaking ? "speech-active dialogue-highlighted" : "dialogue-highlighted"}
            onScroll={event=>setDialogueScroll({top:event.currentTarget.scrollTop,left:event.currentTarget.scrollLeft})}
            wrap="off"
            spellCheck={false}
            value={dialogue}
            onKeyDown={(e) => {
              if (e.key !== "Enter" || e.shiftKey) {
                dialogueEnterRef.current = null;
                return;
              }
              const value = e.currentTarget.value,
                position = e.currentTarget.selectionStart,
                lineStart = value.lastIndexOf("\n", position - 1) + 1,
                foundEnd = value.indexOf("\n", position),
                lineEnd = foundEnd < 0 ? value.length : foundEnd,
                line = value.slice(lineStart, lineEnd),
                parsed = parseDialogue(line),
                close = Math.max(line.indexOf("]"), line.indexOf("］")),
                cursorInsideBody = close >= 0 && position > lineStart + close,
                textAfterCursor = value.slice(position, lineEnd).trim();
              dialogueEnterRef.current = {
                speaker: parsed?.speaker ?? "",
                inherit: Boolean(
                  parsed && cursorInsideBody && textAfterCursor.length > 0,
                ),
              };
            }}
            onChange={(e) =>
              sync("dialogue", e.target.value, e.target.selectionStart)
            }
            onSelect={(e) => {
              if (speaking) return;
              const position = e.currentTarget.selectionStart;
              setPlaybackCursor(position);
              setPlaybackFrameValue(timelineFrameAtOffset(position));
            }}
          />
        </div>
        {sortedCuts.map((cut) => {
          const height = Math.max(0, cut.trimRows ?? 0),
            section = sections.find((s) => s.end === cut.line);
          return (
            <div
              key={cut.id}
              className={`cut-overlay ${selectedCutIds.has(cut.id) ? "selected" : ""}`}
              style={{
                top: `calc(18px + 42px + ${cut.line} * var(--editor-font) * 1.55)`,
                height: `calc(${height} * var(--editor-font) * 1.55)`,
              }}
              onContextMenu={(e) => {
                e.preventDefault();
                setCuts((value) => value.filter((item) => item.id !== cut.id));
                setSelectedCutIds((value) => {
                  const next = new Set(value);
                  next.delete(cut.id);
                  return next;
                });
              }}
            >
              <div className="cut-overlay-band" />
              <div className="cut-overlay-rule" />
              <div className="cut-overlay-controls">
                {editingDurationId === cut.id ? (
                  <input
                    className="duration-handle duration-input"
                    value={durationDraft}
                    autoFocus
                    onChange={(e) => setDurationDraft(e.target.value)}
                    onBlur={() => commitDuration(cut)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") commitDuration(cut);
                      if (e.key === "Escape") setEditingDurationId(null);
                    }}
                    onPointerDown={(e) => e.stopPropagation()}
                  />
                ) : (
                  <button
                    className="duration-handle"
                    title="ドラッグで移動・ダブルクリックで尺を編集・右クリックで削除"
                    onPointerDown={(e) => beginDrag(e, cut.id)}
                    onClick={(e) => {
                      if (!e.shiftKey) setSelectedCutIds(new Set([cut.id]));
                    }}
                    onDoubleClick={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      setDragId(null);
                      startDurationEdit(cut, section?.frames ?? 0);
                    }}
                  >
                    {formatDisplayedDuration(section?.frames ?? 0)}
                  </button>
                )}
                <button
                  className="overlay-resize"
                  title="ドラッグして幅を変更"
                  onPointerDown={(e) => beginResize(e, cut.id)}
                >
                  ▼
                </button>
                <button
                  className={`duration-lock${cut.locked ? " is-locked" : ""}`}
                  aria-pressed={Boolean(cut.locked)}
                  aria-label={cut.locked ? "尺のロックを解除" : "尺をロック"}
                  title={cut.locked ? "尺のロックを解除" : "尺をロック（移動しても尺を維持）"}
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    setCuts((current) => current.map((item) => item.id === cut.id
                      ? { ...item, locked: !item.locked, manual: !item.locked, frames: section?.frames ?? 0 }
                      : item));
                  }}
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <rect x="5" y="10" width="14" height="11" rx="2" />
                    <path d={cut.locked ? "M8 10V7a4 4 0 0 1 8 0v3" : "M8 10V7a4 4 0 0 1 7.5-2"} />
                    <path d="M12 14v3" />
                  </svg>
                </button>
              </div>
            </div>
          );
        })}
        <div
          className="cut-overlay last-duration"
          style={{
            top: `calc(18px + 42px + ${lines} * var(--editor-font) * 1.55)`,
            height: 0,
          }}
        >
          <div className="cut-overlay-rule" />
          <div className="cut-overlay-controls">
            <button className="duration-handle final-duration" title="最終カットの尺を編集" onClick={()=>{ const value=window.prompt('最終カットの尺（秒+コマ）',plus(sections.at(-1)?.frames??0)); if(value!==null){const frames=parseDurationFrames(value);if(frames!==null&&Number.isSafeInteger(frames))handleTimelineEdit({type:'set-duration',cutId:mediaCuts.at(-1)!.id,frames:Math.max(1,frames)});} }}>最終 {formatDisplayedDuration(sections.at(-1)?.frames ?? 0)}</button>
          </div>
        </div>
      </section>
      <footer>
        <span className="ready-dot" />
        {busy || (media.mode==='scenario'?'カット番号／区切りバーはドラッグで移動できます':media.mode==='storyboard'?'ムービーの合成画像を表示 · 見出しタブをドラッグして列順変更':'画像をレイヤーへ配置 · 両端で長さ変更 · カメラはキーフレームで補間')}
      </footer>
      {exportKind && (
        <div
          className="modal-backdrop"
          onPointerDown={() => setExportKind(null)}
        >
          <section
            className="export-dialog"
            onPointerDown={(e) => e.stopPropagation()}
          >
            <h2>
              {exportKind === "xdts"
                ? "XDTS＋セリフボールド"
                : exportKind === "storyboard"
                  ? "コンテ用画像"
                  : exportKind === "storyboardSheet"
                    ? "コンテ用スプレッドシート"
                  : exportKind === "wav"
                    ? "VOICEVOX音声（WAV）"
                    : exportKind === "movie"
                      ? "カット別ムービー（MP4 ZIP）"
                      : exportKind === "spreadsheet"
                        ? "スプレッドシート書き出し"
                        : exportKind === "blender"
                          ? "Blender向け カメラ情報"
                        : "保存・書き出し"}
            </h2>
            <label>
              書き出し名
              <input
                value={exportName}
                onChange={(e) => setExportName(e.target.value)}
                autoFocus
              />
            </label>
            {exportKind === "wav" && (
              <div>
              <div className="export-unit-options" role="radiogroup" aria-label="音声の出力単位">
                {(["part", "scene", "cut"] as MediaExportUnit[]).map((unit) => (
                  <label className="check" key={unit}>
                    <input type="radio" name="wav-unit" checked={mediaExportUnit === unit} onChange={() => setMediaExportUnit(unit)} />
                    {unit === "scene" ? "シーン毎に出力" : unit === "part" ? "パート毎に出力" : "カット毎に出力"}
                  </label>
                ))}
              </div>
              <p className="setting-help">
                選択した単位ごとの尺に合わせたWAVをZIPにまとめます。
              </p>
              </div>
            )}
            {exportKind === "movie" && (
              <div className="story-settings">
                <p className="setting-help">
                  1920×1080・24fps・H.264＋AACのMP4を選択した単位で生成し、ZIPにまとめます。
                </p>
                <div className="export-unit-options" role="radiogroup" aria-label="ムービーの出力単位">
                  {(["part", "scene", "cut"] as MediaExportUnit[]).map((unit) => (
                    <label className="check" key={unit}>
                      <input type="radio" name="movie-unit" checked={mediaExportUnit === unit} onChange={() => setMediaExportUnit(unit)} />
                      {unit === "scene" ? "シーン毎に出力" : unit === "part" ? "パート毎に出力" : "カット毎に出力"}
                    </label>
                  ))}
                </div>
                <label className="check">
                  <input
                    type="checkbox"
                    checked={movieIncludeAudio}
                    onChange={(e) => setMovieIncludeAudio(e.target.checked)}
                  />
                  音声を出力する
                </label>
                {!movieIncludeAudio && (
                  <p className="setting-help">
                    VOICEVOXへ接続せず、無音で書き出します。セリフボールドは台本の尺計算に合わせて表示できます。
                  </p>
                )}
                <p className="setting-help">表示項目はムービー画面の「表示設定」でまとめて変更できます。書き出しにも同じ設定を使います。</p>
                {movieShowDialogueBoard && (
                  <div className="color-settings">
                    <b>話者別セリフボールドの色</b>
                    {speakers.map((speaker, index) => (
                      <label key={speaker}>
                        <span>[{speaker}]</span>
                        <input
                          type="color"
                          value={
                            speakerColors[speaker] ?? colors[index % colors.length]
                          }
                          onChange={(e) =>
                            setSpeakerColors((current) => ({
                              ...current,
                              [speaker]: e.target.value,
                            }))
                          }
                        />
                      </label>
                    ))}
                  </div>
                )}
                {movieShowDialogueBoard && (
                  <p className="setting-help">
                    {movieIncludeAudio
                      ? "VOICEVOX音声の発話中だけ、画面中央より少し左下に表示します。"
                      : "台本から算出した発話タイミングで、画面中央より少し左下に表示します。"}
                  </p>
                )}
              </div>
            )}
            {exportKind === "spreadsheet" && (
              <div className="story-settings">
                <label>
                  ファイル形式
                  <select
                    value={spreadsheetFormat}
                    onChange={(e) =>
                      setSpreadsheetFormat(e.target.value as "xlsx" | "csv")
                    }
                  >
                    <option value="xlsx">XLSX（3シート）</option>
                    <option value="csv">CSV（カット一覧）</option>
                  </select>
                </label>
                <p className="setting-help">
                  XLSXは「カット一覧」「キャラクター別セリフ」「シーン別集計」を作成し、各見出しから並べ替えできます。
                </p>
              </div>
            )}
            {exportKind === "blender" && (
              <div className="story-settings">
                <div className="export-unit-options" role="radiogroup" aria-label="Blenderカメラ情報の出力単位">
                  {(["part", "scene"] as const).map((unit) => (
                    <label className="check" key={unit}>
                      <input
                        type="radio"
                        name="blender-unit"
                        checked={blenderExportUnit === unit}
                        onChange={() => setBlenderExportUnit(unit)}
                      />
                      {unit === "part" ? "パート毎に出力" : "シーン毎に出力"}
                    </label>
                  ))}
                </div>
                <p className="setting-help">
                  選択した単位ごとのJSONを番号順（001.json、002.json…）でZIPにまとめます。全体尺、内包するカット番号、カット尺、セリフ情報を収録します。
                </p>
                <p className="setting-help">
                  Blenderアドオンで読み込むと、区分別コレクション内へカット番号と同名のカメラを追加し、カット開始位置へカメラマーカーを配置します。
                </p>
                <button type="button" onClick={downloadBlenderAddon}>
                  Blenderアドオン（.py）をダウンロード
                </button>
                <p className="setting-help">
                  Blender 3.6〜5.2を対象としています。Blenderの「プリファレンス → アドオン → インストール」で.pyを追加してください。
                </p>
              </div>
            )}
            {exportKind === "xdts" && (
              <div className="color-settings">
                <b>セリフボールドの色</b>
                {speakers.map((speaker, i) => (
                  <label key={speaker}>
                    <span>[{speaker}]</span>
                    <input
                      type="color"
                      value={
                        speakerColors[speaker] ?? colors[i % colors.length]
                      }
                      onChange={(e) =>
                        setSpeakerColors((v) => ({
                          ...v,
                          [speaker]: e.target.value,
                        }))
                      }
                    />
                  </label>
                ))}
              </div>
            )}
            {(exportKind === "storyboard" || exportKind === "storyboardSheet") && (
              <div className="story-settings">
                {exportKind === "storyboardSheet" && (
                  <label>ファイル形式
                    <select value={spreadsheetFormat} onChange={(e) => setSpreadsheetFormat(e.target.value as "xlsx" | "csv")}>
                      <option value="xlsx">XLSX（画像入りコンテ表）</option>
                      <option value="csv">CSV（コンテ表のデータ）</option>
                    </select>
                  </label>
                )}
                <div className="story-size-settings">
                  <label>文字欄の横幅（px）
                    <input type="number" min="100" max="1200" value={storyBlockWidth} onChange={(e) => setStoryBlockWidth(Math.max(100, Math.min(1200, Math.round(+e.target.value))))} />
                  </label>
                  <label>1ブロックの高さ（px）
                    <input type="number" min="100" max="1200" value={storyBlockHeight} onChange={(e) => setStoryBlockHeight(Math.max(100, Math.min(1200, Math.round(+e.target.value))))} />
                  </label>
                </div>
                <label>文字サイズ（px）
                  <input type="number" min="12" max="64" value={storyFontSize} onChange={(e) => setStoryFontSize(Math.max(12, Math.min(64, Math.round(+e.target.value))))} />
                </label>
                <label className="check">
                  <input type="checkbox" checked={storyShowCut} onChange={(e) => setStoryShowCut(e.target.checked)} />
                  カットナンバーを表示
                </label>
                <label className="check">
                  <input type="checkbox" checked={storyShowDuration} onChange={(e) => setStoryShowDuration(e.target.checked)} />
                  尺を表示
                </label>
                <label className="check">
                  <input
                    type="checkbox"
                    checked={includeAction}
                    onChange={(e) => setIncludeAction(e.target.checked)}
                  />
                  ト書きを表示
                </label>
                <label>1ページのマス数
                  <select aria-label="1ページのマス数" value={gridCount} onChange={event=>setGridCount(Number(event.target.value))}>
                    <option value={5}>5マス</option><option value={6}>6マス</option>
                  </select>
                </label>
                <p className="setting-help">画像欄の幅は高さと16:9に合わせて自動調整します。コンテモードの列順・画像・空白マスをそのまま書き出します。空白マスはカット数に含めず、画像欄の中央に縦線を引きます。長文・複数画像は続きのマスに配置します。</p>
                {exportKind === "storyboard" && storyBlockHeight < Math.ceil(storyFontSize * 1.55) + 36 && <p className="setting-help">文字が入るように、ブロックの高さを{Math.ceil(storyFontSize * 1.55) + 36}px以上にしてください。</p>}
                {exportKind === "storyboard" && storyboardExportPixels > 64000000 && <p className="setting-help">画像が大きすぎます。ブロックサイズかブロック数を減らしてください。</p>}
              </div>
            )}
            <div className="dialog-actions">
              <button onClick={() => setExportKind(null)}>キャンセル</button>
              <button
                className="confirm"
                disabled={!exportName.trim() || (exportKind === "storyboard" && (storyBlockHeight < Math.ceil(storyFontSize * 1.55) + 36 || storyboardExportPixels > 64000000))}
                onClick={runExport}
              >
                書き出す
              </button>
            </div>
          </section>
        </div>
      )}
      {importSettingsOpen && (
        <div
          className="modal-backdrop"
          onPointerDown={() => setImportSettingsOpen(false)}
        >
          <section
            className="export-dialog import-dialog"
            onPointerDown={(e) => e.stopPropagation()}
          >
            <h2>読み込み設定</h2>
            <p className="setting-help">Aを名前、Bをセリフとして認識します。</p>
            <div className="pattern-list">
              {dialoguePatterns.map((pattern) => (
                <div key={pattern}>
                  <code>{pattern}</code>
                  <button
                    onClick={() =>
                      setDialoguePatterns((value) =>
                        value.filter((item) => item !== pattern),
                      )
                    }
                  >
                    削除
                  </button>
                </div>
              ))}
            </div>
            <div className="pattern-add">
              <input
                value={patternDraft}
                onChange={(e) => setPatternDraft(e.target.value)}
                placeholder="例：A「B」"
              />
              <button
                onClick={() => {
                  const value = patternDraft.trim();
                  if (
                    value.includes("A") &&
                    value.includes("B") &&
                    !dialoguePatterns.includes(value)
                  ) {
                    setDialoguePatterns((current) => [...current, value]);
                    setPatternDraft("");
                  }
                }}
              >
                登録
              </button>
            </div>
            <b>セリフ内の改行</b>
            <div className="break-settings">
              <label>
                <input
                  type="checkbox"
                  checked={breakComma}
                  onChange={(e) => setBreakComma(e.target.checked)}
                />
                読点（、）
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={breakPeriod}
                  onChange={(e) => setBreakPeriod(e.target.checked)}
                />
                句点（。）
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={breakMarks}
                  onChange={(e) => setBreakMarks(e.target.checked)}
                />
                ！？
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={breakEllipsis}
                  onChange={(e) => setBreakEllipsis(e.target.checked)}
                />
                …／・・・
              </label>
            </div>
            <div className="dialog-actions">
              <button
                className="confirm"
                onClick={() => setImportSettingsOpen(false)}
              >
                設定を閉じる
              </button>
            </div>
          </section>
        </div>
      )}
      {playbackOpen && (
        <div
          className="modal-backdrop"
          onPointerDown={() => setPlaybackOpen(false)}
        >
          <section
            className="export-dialog playback-dialog"
            onPointerDown={(e) => e.stopPropagation()}
          >
            <h2>セリフ再生設定</h2>
            <div className="voice-engine-settings">
              <b>音声エンジン</b>
              <div className="engine-options">
                <label>
                  <input
                    type="radio"
                    name="playback-engine"
                    checked={playbackEngine === "browser"}
                    onChange={() => setPlaybackEngine("browser")}
                  />
                  ブラウザ標準音声
                </label>
                <label>
                  <input
                    type="radio"
                    name="playback-engine"
                    checked={playbackEngine === "voicevox"}
                    disabled={!voicevoxStyles.length}
                    onChange={() => setPlaybackEngine("voicevox")}
                  />
                  VOICEVOX
                </label>
                <button
                  type="button"
                  className="voicevox-help-link"
                  onClick={() => setVoicevoxHelpOpen(true)}
                >
                  設定
                </button>
              </div>
              <label className="voicevox-address">
                <span>VOICEVOX Engine</span>
                <input
                  type="url"
                  value={voicevoxUrl}
                  spellCheck={false}
                  onChange={(e) => setVoicevoxUrl(e.target.value)}
                />
                <button onClick={() => void connectVoicevox()}>接続確認</button>
              </label>
              <small
                className={
                  voicevoxStyles.length ? "connection-ok" : "connection-status"
                }
              >
                {voicevoxStatus}
              </small>
              {voicevoxStyles.length > 0 && speakers.length > 0 && (
                <div className="voicevox-mapping">
                  <b>話者別VOICEVOXスタイル</b>
                  {speakers.map((speaker) => (
                    <label key={speaker}>
                      <span
                        className="speaker-color-name"
                        style={{
                          backgroundColor:
                            speakerColors[speaker] ??
                            colors[speakers.indexOf(speaker) % colors.length],
                        }}
                      >
                        [{speaker}]
                      </span>
                      <select
                        value={
                          voicevoxSpeakerStyles[speaker] ?? voicevoxStyles[0].id
                        }
                        onChange={(e) =>
                          setVoicevoxSpeakerStyles((current) => ({
                            ...current,
                            [speaker]: Number(e.target.value),
                          }))
                        }
                      >
                        {voicevoxStyles.map((style) => (
                          <option key={style.id} value={style.id}>
                            {style.speaker}（{style.name}）
                          </option>
                        ))}
                      </select>
                    </label>
                  ))}
                </div>
              )}
            </div>
            <label className="check">
              <input
                type="checkbox"
                checked={syncPlaybackRate}
                onChange={(e) => setSyncPlaybackRate(e.target.checked)}
              />
              発話速度と尺に合わせる
            </label>
            <label>
              再生速度
              <input
                type="range"
                min="0.5"
                max="2"
                step="0.05"
                value={playbackRate}
                onChange={(e) => setPlaybackRate(Number(e.target.value))}
              />
              <b>{playbackRate.toFixed(2)}倍</b>
            </label>
            {speakers.length > 0 && (
              <div className="color-settings playback-color-settings">
                <b>話者別セリフボールド色</b>
                {speakers.map((speaker, index) => (
                  <label key={speaker}>
                    <span
                      className="speaker-color-name"
                      style={{
                        backgroundColor:
                          speakerColors[speaker] ?? colors[index % colors.length],
                      }}
                    >
                      [{speaker}]
                    </span>
                    <input
                      type="color"
                      value={
                        speakerColors[speaker] ?? colors[index % colors.length]
                      }
                      onChange={(e) =>
                        setSpeakerColors((current) => ({
                          ...current,
                          [speaker]: e.target.value,
                        }))
                      }
                    />
                  </label>
                ))}
              </div>
            )}
            {playbackEngine === "browser" && <div className="pitch-settings">
              <b>話者別の音声ピッチ</b>
              {speakers.map((speaker) => (
                <label key={speaker}>
                  <span
                    className="speaker-color-name"
                    style={{
                      backgroundColor:
                        speakerColors[speaker] ??
                        colors[speakers.indexOf(speaker) % colors.length],
                    }}
                  >
                    [{speaker}]
                  </span>
                  <input
                    type="range"
                    min="0.5"
                    max="2"
                    step="0.05"
                    value={speakerPitch[speaker] ?? 1}
                    onChange={(e) =>
                      setSpeakerPitch((current) => ({
                        ...current,
                        [speaker]: Number(e.target.value),
                      }))
                    }
                  />
                  <b>{(speakerPitch[speaker] ?? 1).toFixed(2)}</b>
                </label>
              ))}
            </div>}
            <p className="setting-help">
              再生はセリフ欄のカーソル位置から始まり、話者名は読み上げません。VOICEVOXを使う場合は、VOICEVOXを起動してから接続確認を押してください。
            </p>
            <p className="setting-help">
              音声合成：<a href="https://voicevox.hiroshiba.jp/" target="_blank" rel="noopener noreferrer">VOICEVOX</a><br />
              生成音声を公開する場合は、使用した音声ライブラリの利用規約に従ってください。
              公開作品にも必要なクレジット（例：VOICEVOX:キャラクター名）を表示してください。
              <br /><a href="https://voicevox.hiroshiba.jp/term/" target="_blank" rel="noopener noreferrer">VOICEVOX利用規約</a>
              {" · "}<a href={`${process.env.NEXT_PUBLIC_BASE_PATH ?? ""}/THIRD_PARTY_LICENSES.md`} target="_blank" rel="noopener noreferrer">第三者ライセンス</a>
            </p>
            <div className="dialog-actions">
              <button
                className="confirm"
                onClick={() => setPlaybackOpen(false)}
              >
                設定を閉じる
              </button>
            </div>
          </section>
        </div>
      )}
      {voicevoxHelpOpen && (
        <div
          className="modal-backdrop voicevox-help-backdrop"
          onPointerDown={() => setVoicevoxHelpOpen(false)}
        >
          <section
            className="export-dialog voicevox-help-dialog"
            onPointerDown={(e) => e.stopPropagation()}
          >
            <h2>VOICEVOX接続設定</h2>
            <ol>
              <li>
                <a
                  href="http://127.0.0.1:50021/setting"
                  target="_blank"
                  rel="noreferrer"
                >
                  VOICEVOX Engine設定
                </a>
                を開きます。
              </li>
              <li>
                <b>CORS Policy Mode</b> は <code>localapps</code> のままにします。
              </li>
              <li>
                <b>Allow Origin</b> に
                <code>{window.location.origin}</code>
                を入力します。
              </li>
            </ol>
            <p className="setting-help">
              設定後はVOICEVOXを完全に終了して再起動し、この画面の「接続確認」を押してください。
              Allow Originには、上記のアドレスだけを入力します。
            </p>
            <div className="dialog-actions">
              <button
                className="confirm"
                onClick={() => setVoicevoxHelpOpen(false)}
              >
                閉じる
              </button>
            </div>
          </section>
        </div>
      )}
      {drawingTarget && <DrawingDialog asset={media.assets.find(asset=>asset.id===drawingTarget.assetId)} onClose={()=>setDrawingTarget(null)} onSave={saveDrawing} />}
      {busy && (
        <div className="busy">
          <div />
          <b>{busy}</b>
        </div>
      )}
    </main>
  );
}
