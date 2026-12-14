"use client";

import { useEffect, useMemo, useRef, useState } from 'react';
import { COLUMN_LABELS, type BoardColumn, type BoardPanel, type DesktopMediaState, type DrawingTarget, type MediaCut, type MediaSetter, type TimelineEdit } from './media-model';
import { createStoryboardLayout, drawStoryboardRow, storyboardDuration, storyboardPanels, type StoryboardLayout, type StoryboardLayoutOptions, type StoryboardRow } from './storyboard-model';
import './storyboard.css';

export type StoryboardModeProps = {
  cuts: MediaCut[]; media: DesktopMediaState; onChange: MediaSetter;
  onTimelineEdit: (edit: TimelineEdit) => void;
  onEditText?: (edit: StoryboardTextEdit) => void;
  textByCut?: Record<string, { action: string; dialogue: string }>;
  /** Compatibility only: the storyboard has no image editing actions. */
  onDraw?: (target: DrawingTarget) => void;
  layoutOptions?: StoryboardLayoutOptions;
};
export type StoryboardTextEdit = { cutId: string; action: string; dialogue: string };
type TextColumn = 'action' | 'dialogue';
type ActiveCell = { rowId: string; column: TextColumn };
const COLUMN_DRAG = 'application/x-storyboard-column';

function PreviewRow({ row, layout, media, selected, onSelect, onEditDuration, onEditText, editing, editorRef, onCommitText, onCancelText }: { row: StoryboardRow; layout: StoryboardLayout; media: DesktopMediaState; selected: boolean; onSelect: () => void; onEditDuration: () => void; onEditText?: (column: TextColumn) => void; editing?: { column: TextColumn; value: string }; editorRef: React.RefObject<HTMLTextAreaElement | null>; onCommitText: (value: string) => void; onCancelText: () => void }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const target = canvas.current;
    if (!target) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) { target.width = target.height = 1; return; }
      target.width = layout.width; target.height = layout.rowHeight;
      const context = target.getContext('2d');
      if (context) drawStoryboardRow(context, row, media, layout);
    },{rootMargin:'600px 0px'});
    observer.observe(target);
    return () => observer.disconnect();
  },[row, media, layout]);
  let durationX = 0;
  for (const column of layout.columns) { if (column === 'duration') break; durationX += layout.widths[column]; }
  let offset = 0;
  const textCells = layout.columns.flatMap(column => { const left = offset; offset += layout.widths[column]; return column === 'action' || column === 'dialogue' ? [{ column, left, width: layout.widths[column] }] : []; });
  return <tr className={`${selected ? 'board-row-selected' : ''} ${row.blank ? 'board-row-blank' : ''}`} aria-label={row.blank ? '空白マス' : `カット ${row.cutName}${row.sampleLabel ? ` ${row.sampleLabel}` : ''}`} onClick={onSelect} onFocus={onSelect} tabIndex={0} data-board-row-kind={row.kind} data-board-cut={row.cutId ?? ''} data-board-frame={row.frame ?? ''} data-board-camera-frames={row.segment?.samples.join(',') ?? ''}>
    <td colSpan={layout.columns.length} className="board-canvas-cell">
      <canvas ref={canvas} width={1} height={1} style={{aspectRatio:layout.width+'/'+layout.rowHeight}} className="board-row-canvas" aria-label={row.blank ? '空白マス。画像欄中央に縦線' : `${row.cutName} ${row.sampleLabel ?? ''} ${row.action.join(' ')} ${row.dialogue.join(' ')} ${row.duration.join(' ')}`} />
      {!!row.cutId && row.kind !== 'pan' && onEditText && textCells.map(cell => {
        const style = { left: (cell.left / layout.width * 100) + '%', width: (cell.width / layout.width * 100) + '%' };
        const label = 'カット' + row.cutName + 'の' + COLUMN_LABELS[cell.column] + 'を編集';
        if (editing?.column === cell.column) return <textarea key={cell.column} ref={editorRef} className="board-inline-text" style={{ ...style, fontSize: 'clamp(16px, 2vw, '+layout.fontSize+'px)', lineHeight: 1.55 }} aria-label={label} defaultValue={editing.value} spellCheck={false} onClick={event => event.stopPropagation()} onBlur={event => onCommitText(event.currentTarget.value)} onKeyDown={event => {
          event.stopPropagation();
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === 'Escape') { event.preventDefault(); onCancelText(); }
          if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); event.currentTarget.blur(); }
        }} />;
        return <button key={cell.column} type="button" className="board-text-edit" style={style} aria-label={label} title="クリックしてこのカットの本文を編集" onClick={event => { event.stopPropagation(); onSelect(); onEditText(cell.column); }}><span aria-hidden="true">✎</span></button>;
      })}
      {!!row.duration.length && layout.columns.includes('duration') && <button type="button" className="board-duration-edit" style={{ left: durationX/layout.width*100+'%', width: layout.widths.duration/layout.width*100+'%' }} aria-label={`カット${row.cutName}の尺を編集`} title="カットの尺を編集" onClick={event => { event.stopPropagation(); onSelect(); onEditDuration(); }}>✎</button>}
    </td>
  </tr>;
}

export default function StoryboardMode({ cuts, media, onChange, onTimelineEdit, onEditText, textByCut, layoutOptions }: StoryboardModeProps) {
  const [fit, setFit] = useState(true);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [layout, setLayout] = useState<StoryboardLayout | null>(null);
  const [message, setMessage] = useState('');
  const [dragColumn, setDragColumn] = useState<BoardColumn | null>(null);
  const [durationDraft, setDurationDraft] = useState('');
  const durationInput = useRef<HTMLInputElement>(null);
  const cancelDuration = useRef(false);
  const [activeCell, setActiveCell] = useState<ActiveCell | null>(null);
  const editorRef = useRef<HTMLTextAreaElement>(null);
  const cutsById = useMemo(() => new Map(cuts.map(cut => [cut.id, cut])), [cuts]);
  const panels = useMemo(() => storyboardPanels(cuts, media), [cuts, media]);
  const selected = panels.find(panel => panel.id === selectedId) ?? panels.find(panel => panel.cutId !== null) ?? panels[0];
  const selectedCut = selected?.cutId ? cutsById.get(selected.cutId) : undefined;
  const selectedName = selected ? selected.cutId === null ? '空白マス' : `カット ${selectedCut?.name ?? ''}` : 'マス未選択';
  const optionsKey = JSON.stringify(layoutOptions ?? {});
  useEffect(() => {
    let alive = true;
    void createStoryboardLayout(cuts, media, JSON.parse(optionsKey) as StoryboardLayoutOptions).then(value => { if (alive) setLayout(value); }).catch(error => { if (alive) setMessage(error instanceof Error ? error.message : 'コンテを表示できませんでした。'); });
    return () => { alive = false; };
  }, [cuts, media, optionsKey]);
  useEffect(() => { setDurationDraft(String(selectedCut?.frames ?? '')); }, [selectedCut?.id, selectedCut?.frames]);
  useEffect(() => { if (activeCell) editorRef.current?.focus(); }, [activeCell]);

  const commitText = (row: StoryboardRow, column: TextColumn, value: string) => {
    const cut = row.cutId && cutsById.get(row.cutId);
    const text = cut && (textByCut?.[cut.id] ?? cut);
    if (cut && text && value !== text[column]) {
      onEditText?.({ cutId: cut.id, action: text.action, dialogue: text.dialogue, [column]: value });
      setMessage('カット ' + cut.name + ' の' + COLUMN_LABELS[column] + 'を更新しました。');
    }
    setActiveCell(null);
  };

  const commitDuration = () => {
    if (!selectedCut) return;
    const frames = Math.round(Number(durationDraft));
    if (!Number.isFinite(frames) || frames < 1) { setDurationDraft(String(selectedCut.frames)); return; }
    if (frames !== selectedCut.frames) { onTimelineEdit({ type: 'set-duration', cutId: selectedCut.id, frames }); setMessage(`カット ${selectedCut.name} の尺を${storyboardDuration(frames)}（${frames}F）に変更しました。`); }
  };
  const addBlank = (position: 'before' | 'after') => {
    const blank: BoardPanel = { id: crypto.randomUUID(), cutId: null, assetIds: [] };
    onChange(current => {
      const next = storyboardPanels(cuts, current); const index = selected ? next.findIndex(panel => panel.id === selected.id) : -1;
      next.splice(index < 0 ? next.length : index + (position === 'after' ? 1 : 0), 0, blank);
      return { ...current, panels: next };
    });
    setSelectedId(blank.id); setMessage('空白マスを追加しました。カット数と尺には含まれません。');
  };
  const removeBlank = () => {
    if (!selected || selected.cutId !== null) return;
    onChange(current => ({ ...current, panels: current.panels.filter(panel => panel.id !== selected.id) })); setSelectedId(null); setMessage('空白マスを削除しました。');
  };
  const reorderColumn = (source: BoardColumn, target: BoardColumn) => {
    if (source === target) return;
    onChange(current => { const columns = [...current.columns], from = columns.indexOf(source), to = columns.indexOf(target); if (from < 0 || to < 0) return current; columns.splice(from, 1); columns.splice(to, 0, source); return { ...current, columns }; });
    setMessage(`${COLUMN_LABELS[source]}列の位置を変更しました。書き出しにも反映されます。`);
  };

  return <section className="storyboard-mode" aria-label="コンテモード" tabIndex={0}>
    <div className="board-toolbar">
      <div className="board-selection"><b>コンテプレビュー</b><span>{selectedName}</span></div>
      <label className="board-cut-duration">カットの尺（フレーム）<input ref={durationInput} type="number" min={1} step={1} disabled={!selectedCut} aria-label="カットの尺（フレーム）" value={durationDraft} onChange={event => setDurationDraft(event.target.value)} onBlur={() => { if (cancelDuration.current) { cancelDuration.current = false; return; } commitDuration(); }} onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); event.currentTarget.blur(); } else if (event.key === 'Escape') { cancelDuration.current = true; setDurationDraft(String(selectedCut?.frames ?? '')); event.currentTarget.blur(); } }} /></label>
      <span className="board-duration-summary">{selectedCut ? storyboardDuration(selectedCut.frames) : ''}</span>
      <span className="board-toolbar-divider" />
      <button type="button" onClick={() => addBlank('before')}>前に空白マス</button>
      <button type="button" onClick={() => addBlank('after')}>後に空白マス</button>
      <button type="button" disabled={selected?.cutId !== null} onClick={removeBlank}>空白マスを削除</button>
      <button aria-pressed={fit} onClick={()=>setFit(value=>!value)}>幅に合わせる</button>
      <span className="board-total">{cuts.length} カット · 空白 {panels.filter(panel => panel.cutId === null).length} マス</span>
    </div>
    <p className="board-help">ムービーの全画像レイヤーを合成して表示します。画像欄の幅は16:9の画像枠に合わせます。画像構成が変わる位置でマスが増え、全体カメラは設定したキーフレームの赤い枠で確認できます。枠内の画像だけを表示します。列名のタブをドラッグして並べ替え。ト書き・セリフ欄をクリックすると、その欄でカットの全文を編集できます。欄の外をクリックするかCtrl＋Enterで反映し、Escで取り消せます。</p>
    <div className="board-live-message" role="status" aria-live="polite">{message}</div>
    <div className="board-paper-scroll">
      {layout ? <table className="board-paper" aria-label="コンテ表" style={{ width: fit?'100%':layout.width, maxWidth:layout.width }}>
        <colgroup>{layout.columns.map(column => <col key={column} style={{ width: layout.widths[column]/layout.width*100+'%' }} />)}</colgroup>
        <thead><tr>{layout.columns.map((column, index) => <th key={column} scope="col" className={dragColumn === column ? 'board-column-dragging' : ''} draggable onDragStart={event => { setDragColumn(column); event.dataTransfer.setData(COLUMN_DRAG, column); event.dataTransfer.effectAllowed = 'move'; }} onDragEnd={() => setDragColumn(null)} onDragOver={event => { if (event.dataTransfer.types.includes(COLUMN_DRAG)) { event.preventDefault(); event.dataTransfer.dropEffect = 'move'; } }} onDrop={event => { event.preventDefault(); const source = event.dataTransfer.getData(COLUMN_DRAG) as BoardColumn; if (media.columns.includes(source)) reorderColumn(source, column); setDragColumn(null); }}>
          <span aria-hidden="true" className="board-tab-grip">⠿</span><span>{COLUMN_LABELS[column]}</span>
          <span className="board-column-actions"><button type="button" disabled={index === 0} aria-label={`${COLUMN_LABELS[column]}列を左へ`} onClick={() => reorderColumn(column, layout.columns[index - 1])}>‹</button><button type="button" disabled={index === layout.columns.length - 1} aria-label={`${COLUMN_LABELS[column]}列を右へ`} onClick={() => reorderColumn(column, layout.columns[index + 1])}>›</button></span>
        </th>)}</tr></thead>
        <tbody>{layout.rows.map(row => {
          const cut = row.cutId && cutsById.get(row.cutId);
          const text = cut && (textByCut?.[cut.id] ?? cut);
          const column = activeCell?.rowId === row.id ? activeCell.column : undefined;
          return <PreviewRow key={row.id} row={row} layout={layout} media={media} selected={selected?.id === row.panelId}
            onSelect={() => setSelectedId(row.panelId)}
            onEditText={onEditText && text ? next => setActiveCell({ rowId: row.id, column: next }) : undefined}
            editing={column && text ? { column, value: text[column] } : undefined} editorRef={editorRef}
            onCommitText={value => { if (column) commitText(row, column, value); }} onCancelText={() => setActiveCell(null)}
            onEditDuration={() => requestAnimationFrame(() => { durationInput.current?.focus(); durationInput.current?.select(); })} />;
        })}</tbody>
      </table> : <div className="board-no-cuts">コンテを合成しています…</div>}
      {!!layout && !layout.rows.length && <div className="board-no-cuts">シナリオモードで台本を読み込むと、カットごとのコンテが表示されます。</div>}
    </div>
  </section>;
}
