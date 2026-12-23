import cytoscape, { type Core, type ElementDefinition, type NodeSingular, type StylesheetJson } from 'cytoscape';
import { ExploreLayout } from './exploreLayout';
import { GraphSearch, type SearchState } from './graphSearch';
import { NodeLocals, nodeLocalsData } from './nodeLocals'; // local variables feature
import { NodePills } from './nodePills';
import { PathNavigation } from './pathNavigation';
import { TruncationMarkers } from './truncationMarkers';
import { heatColor, heatPalette, heatPosition, type HeatRange } from './heatmap';
import { recursionAnnouncement, recursionColor, recursionOutlines } from './recursion';
import { recursionDepth, type RecursionDepth } from '../src/recursion';
import { fileName } from '../src/webview/filePath';
import { edgeRoute, targetLayout, NODE_HEIGHT, NODE_WIDTH, type TargetLayout } from '../src/webview/targetLayout';
import type { BreakpointCounts, CallArg, CallValue, CallValues, DebugPath, GraphData, GraphMessage, GraphNode, HistoryStep, HotCounts, ReturnValues, VariableChildren, WebviewMessage } from '../src/types';
import { MAX_CHILDREN, shortenValue } from '../src/callValues'; // return values + expand features (no vscode imports there)
import { VariablePane } from './variablePane'; // variable inspector panel
import { RecordPane } from './recordPane'; // run & record
import type { WatchFrame } from './watchVariable'; // watch variable

// --- return values feature ---
const MAX_RETURN = 22; // characters of the value on the node; the hook already capped it at 120
// --- end return values feature ---

// --- expand complex variables feature ---
// A preview, not a tree: the full drill-down belongs in the inspector panel, which has the room.
const PREVIEW_CHILDREN = 5;
// --- end expand complex variables feature ---

declare function acquireVsCodeApi(): { postMessage(message: WebviewMessage): void };

type LayoutMode = 'trace' | 'explore';

// --- breakpoint markers ---
// VS Code's breakpoint red, with a white ring so the dot stays visible on any fill (including heatmap red).
export const BREAKPOINT_COLOR = '#e51400';
const BREAKPOINT_DOT = `data:image/svg+xml;utf8,${encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 14 14"><circle cx="7" cy="7" r="5.5" fill="${BREAKPOINT_COLOR}" stroke="#ffffff" stroke-width="1.5"/></svg>`,
)}`;
// --- end breakpoint markers ---

export { historyStepLabel } from './sessionReplay';

export const layoutOptions = {
  name: 'preset' as const,
  padding: 20,
  animate: false,
};

// --- argument vs return feature ---
// Arguments and the return value are captured by two unrelated mechanisms (a DAP pause and the
// sys.monitoring hook), so they only describe one call when sameCall says so (see applyCallPairing).
// Joined on one line they read as "this went in, that came out"; the cap keeps the pair inside
// roughly one rendered line of the node's 160px text box at 12px, so the arrow never ends up
// stranded at the start of a wrap.
const FLOW_JOIN_MAX = 26;

/**
 * "(a=3, b=4)" and "→ 7" as one line when they belong to one call and fit, else as two lines. From
 * different calls they are never joined, and "last" says the value came from an earlier return.
 */
export function flowLines(args: string | undefined, ret: string | undefined, sameCall: boolean): string[] {
  if (args && ret && !sameCall) {
    return [args, `last ${ret}`];
  }
  if (args && ret && `${args} ${ret}`.length <= FLOW_JOIN_MAX) {
    return [`${args} ${ret}`];
  }
  return [...(args ? [args] : []), ...(ret ? [ret] : [])];
}
// --- end argument vs return feature ---

const nodeLabel = (node: NodeSingular): string => [
  `${node.hasClass('chokepoint') ? '◇ ' : ''}${node.data('label')}`,
  // call values feature (args) + return values feature (ret), paired by the argument vs return feature
  ...flowLines(node.data('callArgs') as string | undefined, node.data('callReturn') as string | undefined,
    node.data('callSameCall') === true),
].join('\n');

export function graphStyles(foreground = '#d4d4d4', background = '#252526'): StylesheetJson {
  const palette = heatPalette(foreground);
  return [
    {
      selector: 'node',
      style: {
        label: nodeLabel,
        shape: 'round-rectangle',
        width: NODE_WIDTH,
        height: NODE_HEIGHT,
        'background-color': background,
        'border-color': '#5d8db5',
        'border-width': 2,
        color: foreground,
        'font-size': '14px',
        'font-weight': 'bold',
        'text-valign': 'center',
        'text-halign': 'center',
        'text-wrap': 'wrap',
        'text-max-width': `${NODE_WIDTH - 20}px`,
        'overlay-opacity': 0,
      },
    },
    // --- call values feature --- smaller text so the args line fits the fixed node box
    {
      selector: 'node.has-args',
      style: { 'font-size': '12px', 'text-overflow-wrap': 'anywhere' },
    },
    // --- end call values feature ---
    // --- return values feature --- the return line needs the same smaller type as the args line
    {
      selector: 'node.has-return',
      style: { 'font-size': '12px', 'text-overflow-wrap': 'anywhere' },
    },
    // --- end return values feature ---
    // --- breakpoint markers --- a dot in the top-left corner. Drawn as a background image, so it composes
    // with every other state (path/current/target use the border, hover/selection the underlay, heat the fill).
    {
      selector: 'node.has-breakpoint',
      style: {
        'background-image': BREAKPOINT_DOT,
        'background-width': '14px',
        'background-height': '14px',
        'background-position-x': '7px',
        'background-position-y': '7px',
        'background-fit': 'none',
        'background-repeat': 'no-repeat',
        'background-clip': 'none',
      },
    },
    // --- end breakpoint markers ---
    {
      // Heat changes only the fill; borders, halos, opacity and search overlays still compose.
      selector: 'node.heat-counted',
      style: { 'background-color': (node: NodeSingular) => heatColor(node.data('heatPosition'), palette) },
    },
    {
      selector: 'node.target',
      style: {
        'border-color': '#c586c0', 'border-width': 3,
        'underlay-color': '#c586c0', 'underlay-opacity': 0.15, 'underlay-padding': 8,
      },
    },
    {
      selector: 'node.recursion-member',
      style: {
        'outline-color': (node: NodeSingular) => recursionColor(node.data('recursionGroup')),
        'outline-width': 2, 'outline-offset': 5,
      },
    },
    {
      selector: 'edge',
      style: {
        width: 2,
        'curve-style': 'bezier',
        'line-color': '#8196aa',
        'target-arrow-color': '#8196aa',
        'target-arrow-shape': 'triangle',
        'source-arrow-shape': 'none',
        'arrow-scale': 1.3,
        'overlay-opacity': 0,
      },
    },
    {
      selector: 'edge:loop',
      style: { 'control-point-step-size': 110, 'loop-direction': '90deg', 'loop-sweep': '-75deg' },
    },
    {
      selector: 'edge.same-row',
      style: {
        'curve-style': 'unbundled-bezier',
        'control-point-distances': 'data(controlDistances)',
        'control-point-weights': 'data(controlWeights)',
        'edge-distances': 'node-position',
      },
    },
    {
      selector: 'edge.detour',
      style: {
        'curve-style': 'bezier',
        'line-style': 'dashed',
        width: 1.5,
        opacity: 0.35,
        'line-color': '#8196aa',
        'target-arrow-color': '#8196aa',
      },
    },
    {
      selector: 'edge.recursive',
      style: { 'line-style': 'dashed', width: 2, opacity: 1 },
    },
    {
      selector: '.dimmed',
      style: { opacity: 0.2 },
    },
    {
      selector: 'node.path',
      style: { 'border-color': '#4fc1ff', 'border-width': 3 },
    },
    {
      selector: 'edge.path',
      style: { width: 4, 'line-color': '#4fc1ff', 'target-arrow-color': '#4fc1ff' },
    },
    {
      selector: 'node.current',
      style: {
        'border-color': '#e5c07b',
        'border-width': 5,
        'border-style': 'double',
      },
    },
    {
      selector: 'node:selected',
      style: { 'underlay-color': '#4fc1ff', 'underlay-opacity': 0.2, 'underlay-padding': 8 },
    },
    {
      selector: 'node.hover-faded',
      style: { opacity: 0.4 },
    },
    {
      selector: 'edge.hover-faded',
      style: { opacity: 0.08 },
    },
    {
      selector: 'node.hover-neighbor, node.hovered',
      style: { opacity: 1 },
    },
    {
      selector: 'node.hovered',
      style: { 'underlay-color': '#b5cea8', 'underlay-opacity': 0.3, 'underlay-padding': 10 },
    },
    {
      selector: 'edge.hover-in',
      style: { 'line-color': '#b5cea8', 'target-arrow-color': '#b5cea8' },
    },
    {
      selector: 'edge.hover-out',
      style: { 'line-color': '#ce9178', 'target-arrow-color': '#ce9178' },
    },
    {
      selector: 'edge.path.hover-in, edge.path.hover-out',
      style: { 'line-color': '#4fc1ff', 'target-arrow-color': '#4fc1ff' },
    },
    {
      selector: 'edge.hover-in, edge.hover-out',
      style: { opacity: 1, width: 5, 'arrow-scale': 1.6, 'z-index': 10 },
    },
    {
      selector: 'node.search-hit',
      style: {
        opacity: 1,
        'overlay-color': '#4fc1ff', 'overlay-opacity': 0.25, 'overlay-padding': 12,
      },
    },
    {
      selector: '.noise-hidden',
      style: { display: 'none' },
    },
  ];
}

export class GraphRenderer {
  private path: DebugPath = [];
  private graph: GraphData = { nodes: [], edges: [] };
  public recursionLevels: RecursionDepth[] = [];
  private hotCounts = new Map<string, number>();
  public heatRange: HeatRange | undefined;
  private hoveredId: string | undefined;
  private showNoise = false;
  private mode: LayoutMode = 'trace';
  private exploreLayout?: ExploreLayout;
  private staticPositions = new Map<string, { x: number; y: number }>();
  public layout: TargetLayout | undefined;
  public readonly search: GraphSearch;
  // --- call values feature ---
  private callValues: CallValues = {};

  public callValue(id: string): CallValue | undefined {
    return Object.prototype.hasOwnProperty.call(this.callValues, id) ? this.callValues[id] : undefined;
  }

  /** Puts each node's args line ("sum(a=3, b=4)") under its name; nodes without values get none. */
  public setCallValues(values: CallValues): void {
    this.callValues = { ...values };
    this.applyCallValues();
    this.applyCallLocals(); // local variables feature
  }

  private applyCallValues(): void {
    this.cy.batch(() => this.cy.nodes().forEach(node => {
      const line = this.callValue(node.id())?.line;
      if (line) {
        node.data('callArgs', line).addClass('has-args');
      } else {
        node.removeData('callArgs').removeClass('has-args');
      }
    }));
    this.applyCallPairing(); // argument vs return feature
  }

  // --- argument vs return feature ---
  /**
   * The args and the return value can only be claimed to be one call when that call has finished
   * (the args are stale, so a live pause isn't showing a call whose return doesn't exist yet) and
   * it is the only call the function has made. Anything else risks pairing different calls.
   */
  private applyCallPairing(): void {
    this.cy.batch(() => this.cy.nodes().forEach(node => {
      node.data('callSameCall', this.callValue(node.id())?.stale === true && this.getHotCount(node.id()) === 1);
    }));
  }
  // --- end argument vs return feature ---
  // --- end call values feature ---

  // --- local variables feature ---
  /**
   * Publishes each node's locals band as node data for the NodeLocals overlay to pick up (it
   * re-renders on Cytoscape's `data` event). Deliberately NOT part of the label: the node box is
   * full, and media/graph.test.ts pins the label to the name plus the arguments line.
   */
  private applyCallLocals(): void {
    this.cy.batch(() => this.cy.nodes().forEach(node => {
      const data = nodeLocalsData(this.callValue(node.id()));
      if (data) {
        node.data('callLocals', data).addClass('has-locals');
      } else {
        node.removeData('callLocals').removeClass('has-locals');
      }
    }));
  }
  // --- end local variables feature ---
  // --- breakpoint markers ---
  private breakpoints: BreakpointCounts = {};

  public breakpointCount(id: string): number {
    return Object.prototype.hasOwnProperty.call(this.breakpoints, id) ? this.breakpoints[id] : 0;
  }

  /** Full snapshot (not a delta): nodes absent from it lose their marker. */
  public setBreakpoints(counts: BreakpointCounts): void {
    this.breakpoints = { ...counts };
    this.applyBreakpoints();
  }

  private applyBreakpoints(): void {
    this.cy.batch(() => this.cy.nodes().forEach(node => {
      node.toggleClass('has-breakpoint', this.breakpointCount(node.id()) > 0);
    }));
  }
  // --- end breakpoint markers ---

  constructor(
    private readonly cy: Core,
    private readonly graphRendered: (nodeCount: number) => void = () => {},
    private readonly pathChanged: (current: GraphNode | undefined, active: boolean) => void = () => {},
    searchChanged: (state: SearchState) => void = () => {},
    private readonly heatChanged: (range: HeatRange | undefined) => void = () => {},
    private readonly visibilityChanged: (nodeCount: number) => void = () => {},
    private readonly recursionChanged: (levels: RecursionDepth[]) => void = () => {},
  ) {
    this.cy.autoungrabify(true);
    this.search = new GraphSearch(cy, searchChanged);
  }

  public get layoutMode(): LayoutMode {
    return this.mode;
  }

  public get visibleNodeCount(): number {
    return this.cy.nodes(':visible').length;
  }

  public get visibleChokepointCount(): number {
    return this.cy.nodes(':visible').filter(node => node.data('chokepoint') === true).length;
  }

  public setShowNoise(show: boolean): void {
    if (this.showNoise === show) return;
    this.showNoise = show;
    this.cy.batch(() => this.applyNoiseVisibility());
    // Class styles are lazy; resolve them before querying cached visibility for search and counts.
    this.cy.elements().forEach(element => element.style('display'));
    if (this.hoveredId !== undefined && this.cy.getElementById(this.hoveredId).hidden()) {
      this.hoverNode();
    }
    this.search.refresh();
    this.visibilityChanged(this.visibleNodeCount);
  }

  private applyNoiseVisibility(): void {
    this.cy.elements().removeClass('noise-hidden');
    if (this.showNoise) return;
    const noise = this.cy.nodes().filter(node => node.data('noise') === true);
    noise.addClass('noise-hidden');
    noise.connectedEdges().addClass('noise-hidden');
  }

  public setLayoutMode(mode: LayoutMode): void {
    if (this.mode === mode) return;
    this.mode = mode;
    this.applyLayoutMode();
  }

  private applyLayoutMode(): void {
    this.stopExploreLayout();
    this.cy.autoungrabify(this.mode === 'trace');

    const nodes = this.cy.nodes();
    nodes.unlock();

    if (!nodes.length) return;

    if (this.mode === 'explore') {
      this.startExploreLayout();
    } else {
      this.cy.layout({
        ...layoutOptions,
        positions: Object.fromEntries(this.staticPositions),
      }).run();

      nodes
        .filter(node => this.layout?.pinnedIds.has(node.id()) ?? false)
        .lock();
    }
  }

  private startExploreLayout(): void {
    this.exploreLayout = new ExploreLayout(this.cy);
  }

  private stopExploreLayout(): void {
    this.exploreLayout?.stop();
    this.exploreLayout = undefined;
  }

  public dispose(): void {
    this.search.dispose();
    this.stopExploreLayout();
  }

  public renderGraph(graph: GraphData): void {
    this.graph = graph;
    this.search.clear();
    this.stopExploreLayout();
    this.hoveredId = undefined;
    this.layout = targetLayout(graph);
    const layout = this.layout;
    const nodeIds = new Set(graph.nodes.map(node => node.id));
    const elements: ElementDefinition[] = graph.nodes.map(node => ({
      group: 'nodes',
      data: { ...node, distance: layout.distances.get(node.id) },
      classes: [layout.targetIds.has(node.id) ? 'target' : '', node.chokepoint === true ? 'chokepoint' : '',
        node.recursionGroup !== undefined ? 'recursion-member' : '']
        .filter(Boolean).join(' '),
      position: layout.positions.get(node.id),
      locked: layout.pinnedIds.has(node.id),
    }));
    graph.edges.forEach((edge, index) => {
      if (!nodeIds.has(edge.from) || !nodeIds.has(edge.to)) {
        return;
      }
      let edgeId = `pathfind-edge-${index}`;
      while (nodeIds.has(edgeId)) {
        edgeId = `_${edgeId}`;
      }
      const route = edgeRoute(edge.from, edge.to, layout, index);
      elements.push({
        group: 'edges',
        data: {
          ...edge, id: edgeId, source: edge.from, target: edge.to,
          controlDistances: route.controlDistances,
          controlWeights: route.controlWeights ?? [0.5],
        },
        classes: [route.kind === 'normal' ? '' : route.kind, edge.recursive === true ? 'recursive' : '']
          .filter(Boolean).join(' '),
      });
    });

    this.cy.batch(() => {
      this.cy.elements().remove();
      this.cy.add(elements);
      this.applyNoiseVisibility();
    });
    if (this.cy.nodes().length) {
      this.cy.layout({
        ...layoutOptions, positions: Object.fromEntries(layout.positions),
      }).run();
    }
    // Copy coordinates before Explore can move them or the user can drag nodes.
    this.staticPositions = new Map(this.cy.nodes().map(node => [node.id(), { ...node.position() }]));
    if (this.mode === 'explore') this.applyLayoutMode();
    this.applyCallValues(); // call values feature
    this.applyCallLocals(); // local variables feature
    this.applyBreakpoints(); // breakpoint markers
    this.applyReturnValues(); // return values feature
    this.highlightPath(this.path);
    this.applyHotCounts();
    this.graphRendered(this.visibleNodeCount);
  }

  public setHotCounts(counts: HotCounts): void {
    // Messages contain full cumulative snapshots, not deltas. Retain IDs received before a graph.
    this.hotCounts = new Map(Object.entries(counts).filter(([, count]) => Number.isSafeInteger(count) && count > 0));
    this.applyHotCounts();
  }

  public getHotCount(id: string): number | undefined {
    return this.hotCounts.get(id);
  }

  // --- return values feature ---
  private returnValues: ReturnValues = {};

  /** The full captured value (the node line is shortened); undefined until a call has returned. */
  public returnValue(id: string): string | undefined {
    return Object.prototype.hasOwnProperty.call(this.returnValues, id) ? this.returnValues[id] : undefined;
  }

  /** Full snapshot, like the counts it arrives with: a node absent from it loses its line. */
  public setReturnValues(values: ReturnValues): void {
    this.returnValues = { ...values };
    this.applyReturnValues();
  }

  private applyReturnValues(): void {
    this.cy.batch(() => this.cy.nodes().forEach(node => {
      const value = this.returnValue(node.id());
      if (value === undefined) {
        node.removeData('callReturn').removeClass('has-return');
      } else {
        node.data('callReturn', `→ ${shortenValue(value, MAX_RETURN)}`).addClass('has-return');
      }
    }));
    this.applyCallPairing(); // argument vs return feature
  }
  // --- end return values feature ---

  private applyHotCounts(): void {
    const counted: { node: NodeSingular; count: number }[] = [];
    let min = Infinity;
    let max = 0;
    for (const [id, count] of this.hotCounts) {
      const node = this.cy.getElementById(id);
      if (!node.isNode()) continue;
      counted.push({ node, count });
      min = Math.min(min, count);
      max = Math.max(max, count);
    }
    const range = counted.length ? { min, max } : undefined;
    this.heatRange = range;
    this.cy.batch(() => {
      this.cy.nodes().removeClass('heat-counted').removeData('heatPosition');
      if (range) {
        for (const { node, count } of counted) {
          node.data('heatPosition', heatPosition(count, range)).addClass('heat-counted');
        }
      }
    });
    this.heatChanged(range);
  }

  public highlightPath(path: DebugPath): void {
    this.path = [...path];
    this.recursionLevels = recursionDepth(this.path, this.graph);
    this.applyPathStyles(path);
    const current = path.length ? this.cy.getElementById(path[path.length - 1]) : undefined;
    this.pathChanged(current?.isNode() ? current.data() as GraphNode : undefined, path.length > 0);
    this.recursionChanged(this.recursionLevels);
  }

  /** Browsing source paths must not move the debugger's current-location marker. */
  public previewPath(path?: DebugPath): void {
    this.applyPathStyles(path ?? this.path);
  }

  private applyPathStyles(path: DebugPath): void {
    const pathIds = new Set(path);
    const pathNodes = this.cy.nodes().filter(node => pathIds.has(node.id()));
    const pathEdges = new Set(path.slice(1).map((id, index) => JSON.stringify([path[index], id])));

    this.cy.batch(() => {
      this.cy.elements().removeClass('dimmed path current');
      if (pathNodes.length) {
        this.cy.elements().addClass('dimmed');
        pathNodes.removeClass('dimmed').addClass('path');
        this.cy.edges().filter(edge => pathEdges.has(JSON.stringify([
          edge.data('source'), edge.data('target'),
        ]))).removeClass('dimmed').addClass('path');
      }
      if (this.path.length) {
        const current = this.cy.getElementById(this.path[this.path.length - 1]);
        if (current.isNode()) {
          current.removeClass('dimmed').addClass('current');
        }
      }
      this.applyHover();
    });
  }

  public clearDebugPath(): void {
    this.highlightPath([]);
  }

  public hoverNode(id?: string): void {
    const node = id === undefined ? undefined : this.cy.getElementById(id);
    const nextId = node?.isNode() && node.visible() ? id : undefined;
    if (this.hoveredId === nextId) return;
    this.hoveredId = nextId;
    this.cy.batch(() => this.applyHover());
  }

  private applyHover(): void {
    this.cy.elements().removeClass('hover-faded hover-neighbor hovered hover-in hover-out');
    if (this.hoveredId === undefined) return;
    const node = this.cy.getElementById(this.hoveredId);
    if (!node.isNode() || node.hidden()) return;
    const connections = node.connectedEdges();
    this.cy.elements().addClass('hover-faded');
    connections.connectedNodes().removeClass('hover-faded').addClass('hover-neighbor');
    node.removeClass('hover-faded').addClass('hovered');
    connections.removeClass('hover-faded');
    connections.filter(edge => edge.target().id() === node.id()).addClass('hover-in');
    connections.filter(edge => edge.source().id() === node.id()).addClass('hover-out');
  }
}

export function initializeGraphWebview(): void {
  const vscode = acquireVsCodeApi();
  const container = document.getElementById('graph')!;
  const empty = document.getElementById('empty')!;
  const runtime = document.getElementById('runtime')!;
  const selection = document.getElementById('selection')!;
  const searchInput = document.getElementById('search-input') as HTMLInputElement;
  const searchCount = document.getElementById('search-count')!;
  const searchStatus = document.getElementById('search-status')!;
  const searchPrevious = document.getElementById('search-previous') as HTMLButtonElement;
  const searchNext = document.getElementById('search-next') as HTMLButtonElement;
  const searchSubmit = document.getElementById('search-submit') as HTMLButtonElement;
  const searchResults = document.getElementById('search-results')!;
  let suggestionsOpen = false;
  let searchKind: SearchState['kind'] = 'functions';
  const closeSuggestions = () => {
    suggestionsOpen = false;
    searchResults.hidden = true;
    searchInput.setAttribute('aria-expanded', 'false');
    searchInput.removeAttribute('aria-activedescendant');
  };
  const positionSuggestions = () => {
    const field = searchInput.parentElement!;
    const header = field.closest('header')!;
    // Keep the dropdown below the controls so it cannot intercept another Suggest Breakpoint click.
    searchResults.style.top = `${header.getBoundingClientRect().bottom - field.getBoundingClientRect().top + 4}px`;
  };
  const showNoise = document.getElementById('show-noise') as HTMLInputElement;
  const noiseCount = document.getElementById('noise-count')!;
  const clearHighlights = document.getElementById('clear-highlights') as HTMLButtonElement;
  const whereToBreak = document.getElementById('where-to-break') as HTMLButtonElement;
  const theme = getComputedStyle(document.body);
  const foreground = theme.getPropertyValue('--vscode-editor-foreground').trim() || '#d4d4d4';
  const palette = heatPalette(foreground);
  const heatLegend = document.getElementById('heat-legend')!;
  const heatScale = document.getElementById('heat-scale')!;
  const heatLow = document.getElementById('heat-low')!;
  const heatHigh = document.getElementById('heat-high')!;
  const heatNote = document.getElementById('heat-note')!;
  const recursionBanner = document.getElementById('recursion-banner')!;
  let tooltipNodeId: string | undefined;
  let tooltipPosition: { x: number; y: number } | undefined;
  const cy = cytoscape({
    container,
    elements: [],
    style: graphStyles(
      foreground,
      theme.getPropertyValue('--vscode-sideBar-background').trim() || '#252526',
    ),
    layout: { name: 'preset' },
    minZoom: 0.05,
    maxZoom: 3,
  });
  const updateEmpty = (count: number) => {
    const noiseFunctions = cy.nodes().filter(node => node.data('noise') === true).length;
    noiseCount.textContent = `(${noiseFunctions} ${showNoise.checked ? 'shown' : 'hidden'})`;
    noiseCount.hidden = noiseFunctions === 0;
    clearHighlights.disabled = cy.nodes().length === 0;
    empty.hidden = count > 0;
    empty.textContent = cy.nodes().length && !count
      ? 'Noise functions are hidden. Enable Show Noise to display them.'
      : 'No functions in this graph';
  };
  const updateChokepoints = () => {
    whereToBreak.disabled = false;
    whereToBreak.title = renderer.visibleChokepointCount === 0
      ? 'Check for breakpoint suggestions; no chokepoints found in this graph'
      : 'Show diamond-marked chokepoints; use the search arrows to cycle breakpoint suggestions';
  };
  const renderer = new GraphRenderer(cy, count => {
    updateEmpty(count);
    updateChokepoints();
    selection.textContent = 'Click a function to see its source location';
    searchInput.value = '';
    renderLayoutLabels();
  }, (current, active) => {
    runtime.textContent = current
      ? `You are here: ${current.label} · ${fileName(current.file)}:${current.line}`
      : active ? 'Current function is outside this graph' : 'No runtime path';
  }, state => {
    searchKind = state.kind;
    const chokepoints = state.kind === 'chokepoints';
    searchInput.placeholder = chokepoints ? 'Chokepoints — type to search' : 'Go to function';
    searchCount.textContent = state.count ? `${state.index + 1} of ${state.count}` : chokepoints || state.query ? 'No results' : '0 results';
    searchCount.hidden = false;
    searchPrevious.disabled = searchNext.disabled = state.count === 0;
    searchPrevious.setAttribute('aria-label', chokepoints ? 'Previous chokepoint' : 'Previous match');
    searchNext.setAttribute('aria-label', chokepoints ? 'Next chokepoint' : 'Next match');
    searchPrevious.title = `${chokepoints ? 'Previous chokepoint' : 'Previous match'} (Shift+Enter)`;
    searchNext.title = `${chokepoints ? 'Next chokepoint' : 'Next match'} (Enter)`;
    searchSubmit.title = chokepoints ? 'Next chokepoint (Enter)' : 'Search / next match (Enter)';
    searchInput.setAttribute('aria-invalid', String(!!state.query && state.count === 0));
    searchStatus.textContent = state.node
      ? `${chokepoints ? `Chokepoint ${state.index + 1} of ${state.count}: ` : ''}${state.node.label} — ${fileName(state.node.file)}:${state.node.line}`
      : chokepoints ? 'No visible chokepoints in this graph' : state.query ? 'No matching functions' : 'Enter a function name';
    searchStatus.title = state.node ? `${state.node.file}:${state.node.line}` : '';
    renderSuggestions(state);
  }, range => {
    heatLegend.hidden = !range;
    if (range) {
      const equal = range.min === range.max;
      heatLow.textContent = `${range.min.toLocaleString()}${equal ? ' calls' : ' (yellow)'}`;
      heatHigh.textContent = equal ? 'Midpoint color' : `${range.max.toLocaleString()} (red)`;
      heatScale.style.background = equal
        ? heatColor(0.5, palette)
        : `linear-gradient(to right, ${heatColor(0, palette)}, ${heatColor(1, palette)})`;
      heatScale.setAttribute('aria-label', equal
        ? `All recorded functions have ${range.min} calls; midpoint color`
        : `${range.min} calls in yellow to ${range.max} calls in red`);
      heatNote.textContent = equal
        ? 'Equal counts use the midpoint color.'
        : 'Linear scale for this graph; colors rescale as counts change.';
    }
    if (tooltipNodeId !== undefined) refreshTooltipCount();
  }, count => { updateEmpty(count); updateChokepoints(); }, levels => {
    recursionBanner.hidden = levels.length === 0;
    recursionBanner.textContent = recursionAnnouncement(levels);
    recursionBanner.title = levels.map(level => {
      const names = level.members.map(id => cy.getElementById(id).data('label') as string);
      return `Group ${level.group}: ${names.join(' / ')}; depth ${level.depth}`;
    }).join('\n');
  });

  const truncationMarkers = new TruncationMarkers(cy, document.getElementById('truncation-markers')!,
    message => vscode.postMessage(message));
  const nodePills = new NodePills(cy, document.getElementById('node-pills')!);

  // --- variable inspector panel ---
  const paneHost = document.getElementById('variable-pane') as HTMLElement;
  const paneTitle = document.getElementById('variable-pane-title') as HTMLElement;
  const paneResizer = document.getElementById('variable-resizer') as HTMLElement;
  const paneToggle = document.getElementById('toggle-variables') as HTMLButtonElement;
  const paneClose = document.getElementById('variable-pane-close') as HTMLButtonElement;
  // --- variable history ---
  // The finished session's steps, kept here because the pane needs the whole run, not just the
  // step being scrubbed. Set from the sessionHistory message; empty while recording, by design.
  let historySteps: HistoryStep[] = [];
  /** Set once the navigation exists, so a timeline click can move the whole UI to that step. */
  let goToStep: (index: number) => void = () => {};
  // --- end variable history ---
  // --- variable card ---
  // The pane re-renders its content element; the "More tools" disclosure beside it is static, so
  // the value-search input inside it keeps focus and caret across re-renders.
  const paneContent = document.getElementById('variable-pane-content') as HTMLElement;
  const paneTools = document.getElementById('variable-tools') as HTMLElement;
  const paneToolsBody = document.getElementById('variable-tools-body') as HTMLElement;
  // --- end variable card ---
  const variablePane = new VariablePane(paneContent, paneTitle, {
    requestChildren: ref => requestChildren(ref, MAX_CHILDREN),
    // --- variable card ---
    requestSites: (nodeId, name) => vscode.postMessage({ type: 'variableSites', nodeId, name }),
    openSite: (nodeId, file, line) => vscode.postMessage({ type: 'nodeClicked', id: nodeId, file, line }),
    // --- end variable card ---
    // --- variable history ---
    historyStepPicked: index => goToStep(index),
    labelOf: nodeId => {
      const element = cy.getElementById(nodeId);
      return element.length && element.isNode() ? element.data('label') as string : undefined;
    },
    // --- end variable history ---
  }, paneToolsBody); // variable card: the timeline and search results live under "More tools"

  /** Which node the pane describes, and whether a recorded step is being scrubbed. */
  let paneSelection: string | undefined;
  let paneHistoryStep = false;
  let paneStep: HistoryStep | undefined; // per-step variable capture: the step being scrubbed

  const refreshPane = () => {
    if (paneHost.hidden) {
      return;
    }
    const node = paneSelection === undefined ? undefined : cy.getElementById(paneSelection);
    variablePane.update({
      label: node?.isNode() ? (node.data('label') as string) : undefined,
      nodeId: node?.isNode() ? paneSelection : undefined, // variable card
      value: paneSelection === undefined ? undefined : renderer.callValue(paneSelection),
      returnValue: paneSelection === undefined ? undefined : renderer.returnValue(paneSelection),
      children: childrenByRef,
      historyStep: paneHistoryStep,
      // --- per-step variable capture ---
      // Only read while historyStep is set; undefined there means that step recorded nothing for
      // this node (not Python, no graph open while recording, or the budget evicted it).
      historyValues: paneSelection === undefined ? undefined : paneStep?.values?.[paneSelection],
      // --- end per-step variable capture ---
    });
  };

  const selectForPane = (id: string | undefined, fromHistory = false, step?: HistoryStep) => {
    paneSelection = id;
    paneHistoryStep = fromHistory;
    paneStep = fromHistory ? step : undefined; // per-step variable capture
    refreshPane();
  };

  // --- watch variable ---
  /** The highlighted path the watch resolves against: the live stack, or a scrubbed step's path. */
  let watchPath: DebugPath = [];

  /**
   * One frame per path position, outer caller first.
   *
   * Values come from the recorded step while scrubbing and from the live capture otherwise. A
   * CallValue and a StepValues both satisfy WatchSource, so neither is converted or copied. An id
   * with no node in this graph is left label-less, which watchModel reads as "outside graph".
   */
  const watchFrames = (): WatchFrame[] => watchPath.map(id => {
    const element = cy.getElementById(id);
    const label = element.length && element.isNode() ? element.data('label') as string : undefined;
    const values = paneStep ? paneStep.values?.[id] : renderer.callValue(id);
    return {
      id,
      ...(label === undefined ? {} : { label }),
      ...(values ? { values } : {}),
    };
  });

  // --- search by value ---
  /**
   * The value-search bar, built ONCE here rather than rendered by the pane.
   *
   * render() calls replaceChildren() on the pane body, so a bar drawn as part of a render would be
   * destroyed and rebuilt on every path change - losing focus and the caret mid-typing. Built once
   * and inserted beside the body, it survives every re-render, exactly like the watch input.
   * It is created in script because the pane's markup lives outside this feature's reach.
   */
  const searchBar = document.createElement('div');
  searchBar.className = 'watch-bar vsearch-bar';
  const searchLabel = searchBar.appendChild(document.createElement('label'));
  searchLabel.htmlFor = 'value-input';
  searchLabel.textContent = 'Value';
  const searchInputValue = searchBar.appendChild(document.createElement('input'));
  searchInputValue.id = 'value-input';
  searchInputValue.type = 'text';
  searchInputValue.placeholder = 'find a value';
  searchInputValue.autocomplete = 'off';
  searchInputValue.spellcheck = false;
  searchInputValue.setAttribute('aria-describedby', 'value-status');
  const containsLabel = searchBar.appendChild(document.createElement('label'));
  containsLabel.className = 'vsearch-contains';
  containsLabel.htmlFor = 'value-contains';
  const containsBox = containsLabel.appendChild(document.createElement('input'));
  containsBox.id = 'value-contains';
  containsBox.type = 'checkbox';
  containsLabel.appendChild(document.createTextNode('contains'));
  containsLabel.title = 'Also match values that merely contain the text, such as 7 inside [7, 8]';
  const searchClear = searchBar.appendChild(document.createElement('button'));
  searchClear.type = 'button';
  searchClear.hidden = true;
  searchClear.textContent = '×';
  searchClear.id = 'value-clear';
  searchClear.setAttribute('aria-label', 'Clear the value search');
  searchClear.title = 'Clear';
  const valueStatus = document.createElement('span');
  valueStatus.id = 'value-status';
  valueStatus.setAttribute('role', 'status');
  valueStatus.setAttribute('aria-live', 'polite');
  valueStatus.textContent = 'No value searched';
  paneTools.insertBefore(searchBar, paneToolsBody); // variable card: under "More tools", not the header
  document.querySelector('.sr-only')?.appendChild(valueStatus);

  const refreshSearch = () => {
    if (paneHost.hidden) {
      return;
    }
    variablePane.setSearch(searchInputValue.value, containsBox.checked);
    const searching = searchInputValue.value.trim();
    searchClear.hidden = !searching;
    valueStatus.textContent = searching
      ? `Searching for ${searching}${containsBox.checked ? ', including containing values' : ''}`
      : 'No value searched';
  };
  // Debounced: a long run that is past the index cache is re-scanned per keystroke, and this keeps
  // typing smooth there. Short runs are instant either way.
  let searchTimer: ReturnType<typeof setTimeout> | undefined;
  searchInputValue.addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(refreshSearch, 120);
  });
  containsBox.addEventListener('change', refreshSearch);
  searchClear.addEventListener('click', () => {
    clearTimeout(searchTimer);
    searchInputValue.value = '';
    refreshSearch();
    searchInputValue.focus();
  });
  // --- end search by value ---

  // The watched name is set from the variable card; here only the path it resolves against moves.
  const refreshWatch = () => {
    if (paneHost.hidden) {
      return;
    }
    variablePane.setWatchFrames(watchFrames());
    variablePane.setHistory(historySteps); // variable history
  };
  // --- end watch variable ---

  const PANE_MIN = 220;
  const PANE_MAX = 640;
  const paneWidthKey = 'pathfinder.variablePane.width';
  const setPaneWidth = (width: number) => {
    const clamped = Math.round(Math.max(PANE_MIN, Math.min(PANE_MAX, width)));
    paneHost.style.setProperty('--pf-pane-width', `${clamped}px`);
    try {
      localStorage.setItem(paneWidthKey, String(clamped)); // best effort: fine if storage is blocked
    } catch {
      // ignore
    }
  };
  try {
    const saved = Number(localStorage.getItem(paneWidthKey));
    if (Number.isFinite(saved) && saved > 0) {
      setPaneWidth(saved);
    }
  } catch {
    // ignore
  }

  const showPane = (show: boolean) => {
    paneHost.hidden = !show;
    paneResizer.hidden = !show;
    paneToggle.setAttribute('aria-pressed', String(show));
    if (show) {
      refreshPane();
      refreshWatch(); // watch variable
      refreshSearch(); // search by value
    }
    cy.resize(); // the graph just changed width
  };
  paneToggle.addEventListener('click', () => showPane(paneHost.hidden));
  paneClose.addEventListener('click', () => showPane(false));

  // --- run & record ---
  const recordHost = document.getElementById('record-pane') as HTMLElement;
  const recordGap = document.getElementById('record-resizer') as HTMLElement;
  const recordToggle = document.getElementById('toggle-record') as HTMLButtonElement;
  const byId = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
  const recordPane = new RecordPane({
    file: byId('record-file'), args: byId('record-args'), python: byId('record-python'),
    build: byId('record-build'), buildRow: byId('record-build-row'),
    start: byId('record-start'), stop: byId('record-stop'), status: byId('record-status'),
    result: byId('record-result'), output: byId('record-output'), outputBox: byId('record-output-box'),
  }, {
    post: message => vscode.postMessage(message),
    goToStep: index => goToStep(index),
  });
  const showRecord = (show: boolean) => {
    recordHost.hidden = !show;
    recordGap.hidden = !show;
    recordToggle.setAttribute('aria-pressed', String(show));
    if (show) {
      vscode.postMessage({ type: 'recordSetup' }); // the graph's files may have changed since
    }
    cy.resize();
  };
  recordToggle.addEventListener('click', () => showRecord(recordHost.hidden));
  byId('record-pane-close').addEventListener('click', () => showRecord(false));
  // --- end run & record ---

  paneResizer.addEventListener('pointerdown', event => {
    event.preventDefault();
    paneResizer.classList.add('dragging');
    paneResizer.setPointerCapture(event.pointerId);
    const startX = event.clientX;
    const startWidth = paneHost.getBoundingClientRect().width;
    const move = (moved: PointerEvent) => setPaneWidth(startWidth - (moved.clientX - startX));
    const up = () => {
      paneResizer.classList.remove('dragging');
      paneResizer.removeEventListener('pointermove', move);
      paneResizer.removeEventListener('pointerup', up);
      cy.resize();
    };
    paneResizer.addEventListener('pointermove', move);
    paneResizer.addEventListener('pointerup', up);
  });
  // --- end variable inspector panel ---
  const nodeLocals = new NodeLocals(cy, document.getElementById('node-locals')!); // local variables feature

  const renderSuggestions = (state: SearchState) => {
    searchResults.replaceChildren();
    if (!suggestionsOpen || (state.kind === 'functions' && !state.query)) { closeSuggestions(); return; }
    const matches = renderer.search.results();
    matches.forEach((node, index) => {
      const option = searchResults.appendChild(document.createElement('li'));
      option.id = `search-option-${index}`;
      option.dataset.nodeId = node.id;
      option.setAttribute('role', 'option');
      option.setAttribute('aria-selected', String(index === state.index));
      const name = option.appendChild(document.createElement('span'));
      name.className = 'suggestion-name';
      if (node.chokepoint === true) {
        const diamond = name.appendChild(document.createElement('span'));
        diamond.className = 'chokepoint-icon';
        diamond.textContent = '◇';
        diamond.setAttribute('aria-hidden', 'true');
        option.setAttribute('aria-label', `Chokepoint: ${node.label}, ${fileName(node.file)}:${node.line}`);
      }
      name.appendChild(document.createElement('code')).textContent = node.label;
      option.appendChild(document.createElement('small')).textContent = `${fileName(node.file)}:${node.line}`;
      if (index === state.index) searchInput.setAttribute('aria-activedescendant', option.id);
    });
    if (!matches.length) {
      searchInput.removeAttribute('aria-activedescendant');
      const emptyResult = searchResults.appendChild(document.createElement('li'));
      emptyResult.className = 'empty-result';
      emptyResult.textContent = state.kind === 'chokepoints'
        ? cy.nodes().length ? 'No shared breakpoint location found in the visible graph.' : 'Load a graph to find breakpoint suggestions.'
        : 'No matching functions';
      emptyResult.setAttribute('role', 'option');
      emptyResult.setAttribute('aria-disabled', 'true');
    }
    searchResults.hidden = false;
    positionSuggestions();
    searchInput.setAttribute('aria-expanded', 'true');
    searchResults.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  };

  // Enclosures use an SVG overlay so they do not add synthetic nodes to layout, search or paths.
  const outlineHost = document.getElementById('recursion-outlines')!;
  const outlineSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  outlineHost.appendChild(outlineSvg);
  const recursionGroupLegend = document.getElementById('recursion-group-legend')!;
  const recursiveEdgeLegend = document.getElementById('recursive-edge-legend')!;
  let outlineFrame: number | undefined;
  const renderRecursionOutlines = () => {
    outlineFrame = undefined;
    const groups = recursionOutlines(cy);
    outlineHost.hidden = recursionGroupLegend.hidden = groups.length === 0;
    recursiveEdgeLegend.hidden = cy.edges('.recursive:visible').length === 0;
    const zoom = cy.zoom();
    const pan = cy.pan();
    outlineSvg.replaceChildren();
    for (const group of groups) {
      const rect = document.createElementNS(outlineSvg.namespaceURI, 'rect');
      rect.setAttribute('x', String(group.x * zoom + pan.x));
      rect.setAttribute('y', String(group.y * zoom + pan.y));
      rect.setAttribute('width', String(group.width * zoom));
      rect.setAttribute('height', String(group.height * zoom));
      rect.setAttribute('rx', String(12 * zoom));
      rect.setAttribute('stroke', group.color);
      rect.setAttribute('data-recursion-group', String(group.group));
      outlineSvg.appendChild(rect);
      if (zoom < 0.25) continue;
      const label = document.createElementNS(outlineSvg.namespaceURI, 'text');
      label.setAttribute('x', String((group.x + 8) * zoom + pan.x));
      label.setAttribute('y', String((group.y - 5) * zoom + pan.y));
      label.setAttribute('fill', group.color);
      label.setAttribute('font-size', String(Math.max(9, Math.min(13, 12 * zoom))));
      label.textContent = `Recursion ${group.group}`;
      outlineSvg.appendChild(label);
    }
  };
  const scheduleRecursionOutlines = () => {
    outlineFrame ??= requestAnimationFrame(renderRecursionOutlines);
  };
  cy.on('viewport resize position add remove style', scheduleRecursionOutlines);

  whereToBreak.addEventListener('click', () => {
    searchInput.value = '';
    searchInput.focus({ preventScroll: true });
    suggestionsOpen = true;
    renderer.search.findChokepoints();
  });

  document.addEventListener('mousedown', event => {
    if (!(event.target as HTMLElement).closest('#search-form, #where-to-break')) closeSuggestions();
  });

  searchInput.addEventListener('input', () => {
    suggestionsOpen = true;
    renderer.search.find(searchInput.value);
  });
  searchInput.addEventListener('focus', () => {
    if (searchInput.value.trim()) { suggestionsOpen = true; renderer.search.find(searchInput.value); }
  });
  searchInput.addEventListener('blur', closeSuggestions);
  searchResults.addEventListener('mousedown', event => event.preventDefault());
  searchResults.addEventListener('click', event => {
    const option = (event.target as HTMLElement).closest<HTMLElement>('[data-node-id]');
    if (!option?.dataset.nodeId) return;
    renderer.search.choose(option.dataset.nodeId);
    closeSuggestions();
  });
  document.getElementById('search-form')!.addEventListener('submit', event => {
    event.preventDefault();
    if (suggestionsOpen && searchKind === 'functions') { closeSuggestions(); return; }
    renderer.search.move(1);
  });
  searchInput.addEventListener('keydown', event => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      suggestionsOpen = true;
      renderer.search.move(event.key === 'ArrowDown' ? 1 : -1);
    } else if (event.key === 'Enter' && event.shiftKey) {
      event.preventDefault();
      renderer.search.move(-1);
    } else if (event.key === 'Escape') {
      closeSuggestions();
      searchInput.value = '';
      renderer.search.clear();
      searchInput.blur();
    }
  });
  searchPrevious.addEventListener('click', () => renderer.search.move(-1));
  searchNext.addEventListener('click', () => renderer.search.move(1));

  const layoutLabels = document.getElementById('layout-labels')!;
  const renderLayoutLabels = () => {
    layoutLabels.replaceChildren();
    if (renderer.layoutMode === 'explore') return;
    const zoom = cy.zoom();
    const pan = cy.pan();
    for (const annotation of renderer.layout?.annotations ?? []) {
      const label = layoutLabels.appendChild(document.createElement('span'));
      label.textContent = annotation.label;
      label.style.left = `${annotation.x * zoom + pan.x}px`;
      label.style.top = `${annotation.y * zoom + pan.y}px`;
      label.style.fontSize = `${Math.max(9, Math.min(13, 12 * zoom))}px`;
      label.hidden = zoom < 0.25;
    }
  };
  cy.on('viewport resize', renderLayoutLabels);
  const layoutMode = document.getElementById('layout-mode') as HTMLSelectElement;
  layoutMode.addEventListener('change', () => {
    renderer.setLayoutMode(layoutMode.value === 'explore' ? 'explore' : 'trace');
    renderLayoutLabels();
  });

  cy.on('tap', 'node', event => {
    const node = event.target.data() as GraphNode;
    selection.textContent = `${node.label} · ${fileName(node.file)}:${node.line}`;
    selection.title = node.file;
    // variable inspector panel: additive, so click-to-source below is untouched
    // per-step variable capture: while scrubbing, stay on that step - clicking a caller on the
    // highlighted path is the only way to reach the outer frames the step recorded.
    selectForPane(node.id, paneHistoryStep, paneStep);
    vscode.postMessage({ type: 'nodeClicked', id: node.id, file: node.file, line: node.line });
  });

  // --- hover tooltip feature ---
  // Positioned in the coordinate space of <main> (which #graph fills exactly), so
  // Cytoscape's rendered coordinates can be used directly as CSS offsets.
  const tooltipHost = container.parentElement!;
  const tooltip = document.createElement('div');
  tooltip.id = 'node-tooltip';
  tooltip.setAttribute('role', 'tooltip');
  tooltip.hidden = true;
  const tooltipName = tooltip.appendChild(document.createElement('div'));
  tooltipName.className = 'tooltip-name';
  const tooltipFile = tooltip.appendChild(document.createElement('div'));
  const tooltipLines = tooltip.appendChild(document.createElement('div'));
  tooltipLines.className = 'tooltip-lines';
  const tooltipConnections = tooltip.appendChild(document.createElement('div'));
  const tooltipDistance = tooltip.appendChild(document.createElement('div'));
  const tooltipChokepoint = tooltip.appendChild(document.createElement('div'));
  const tooltipRecursion = tooltip.appendChild(document.createElement('div'));
  const tooltipCalls = tooltip.appendChild(document.createElement('div'));
  // --- expand complex variables feature ---
  // Children already fetched for this pause, keyed by variablesReference. Cleared whenever a new
  // callValues snapshot arrives, because that is exactly when the old references stopped meaning
  // anything. ONE cache shared by the tooltip preview and the variable inspector pane, so opening
  // the pane on a value you have already hovered costs no further round-trips.
  const childrenByRef = new Map<number, VariableChildren>();
  const requestedRefs = new Set<number>();

  /** Asks for a page of children once per reference per pause. */
  const requestChildren = (ref: number, count: number) => {
    if (requestedRefs.has(ref)) {
      return;
    }
    requestedRefs.add(ref);
    vscode.postMessage({ type: 'expandVariable', ref, start: 0, count });
  };

  /** Draws an expandable value's first children under its row, asking for them once if needed. */
  const renderChildren = (host: HTMLElement, arg: CallArg) => {
    if (!arg.ref) {
      return;
    }
    const known = childrenByRef.get(arg.ref);
    if (!known) {
      // The pane asks for a full page; whichever asks first fills the shared cache.
      requestChildren(arg.ref, MAX_CHILDREN);
      return; // the answer re-renders the tooltip if it is still open on this node
    }
    if (known.stale || !known.children.length) {
      return;
    }
    for (const child of known.children.slice(0, PREVIEW_CHILDREN)) {
      const row = host.appendChild(document.createElement('div'));
      row.className = 'tooltip-child';
      row.textContent = `${child.name} = ${child.value ?? ''}`;
    }
    const hidden = (known.more ?? 0) + Math.max(0, known.children.length - PREVIEW_CHILDREN);
    if (hidden > 0) {
      const row = host.appendChild(document.createElement('div'));
      row.className = 'tooltip-child tooltip-lines';
      row.textContent = `+${hidden} more`;
    }
  };
  // --- end expand complex variables feature ---

  // --- call values feature ---
  const tooltipArgs = tooltip.appendChild(document.createElement('div'));
  tooltipArgs.className = 'tooltip-args';
  const renderTooltipArgs = (value: CallValue | undefined) => {
    tooltipArgs.replaceChildren();
    tooltipArgs.hidden = !value;
    if (!value) {
      return;
    }
    const heading = tooltipArgs.appendChild(document.createElement('div'));
    heading.className = 'tooltip-args-heading';
    heading.textContent = value.atEntry
      ? 'Arguments (paused on first line: as passed)'
      : 'Arguments (value at pause: may have been reassigned since the call)';
    if (!value.args.length) {
      tooltipArgs.appendChild(document.createElement('div')).textContent = '(no parameters)';
    }
    for (const arg of value.args) {
      const row = tooltipArgs.appendChild(document.createElement('div'));
      row.className = 'tooltip-arg';
      row.textContent = arg.value === undefined ? `${arg.name} = (not in locals)` : `${arg.name} = ${arg.value}`;
      renderChildren(tooltipArgs, arg); // expand complex variables feature
    }
    const notes = [
      ...(value.more ? [`+${value.more} more ${value.more === 1 ? 'call' : 'calls'} of this function on the stack (showing the innermost)`] : []),
      ...(value.stale ? ['Program has resumed: last values seen at the previous pause'] : []),
    ];
    for (const note of notes) {
      const row = tooltipArgs.appendChild(document.createElement('div'));
      row.className = 'tooltip-lines';
      row.textContent = note;
    }
  };
  // --- end call values feature ---
  // --- local variables feature ---
  // Its own section under the arguments, so the two never run together and the node's three-row
  // band stays a preview of this full list.
  const tooltipLocals = tooltip.appendChild(document.createElement('div'));
  tooltipLocals.className = 'tooltip-locals';
  const renderTooltipLocals = (value: CallValue | undefined) => {
    tooltipLocals.replaceChildren();
    const locals = value?.locals;
    tooltipLocals.hidden = !locals?.length;
    if (!locals?.length) {
      return;
    }
    tooltipLocals.classList.toggle('stale', value?.stale === true);
    const heading = tooltipLocals.appendChild(document.createElement('div'));
    heading.className = 'tooltip-locals-heading';
    heading.textContent = 'Local variables (value at pause)';
    for (const local of locals) {
      const row = tooltipLocals.appendChild(document.createElement('div'));
      row.className = 'tooltip-local';
      row.textContent = `${local.name} = ${local.value}`;
      renderChildren(tooltipLocals, local); // expand complex variables feature
    }
    const hidden = (value?.localsCount ?? locals.length) - locals.length;
    if (hidden > 0) {
      const note = tooltipLocals.appendChild(document.createElement('div'));
      note.className = 'tooltip-lines';
      note.textContent = `+${hidden} more not shown`;
    }
  };
  // --- end local variables feature ---
  // --- breakpoint markers ---
  const tooltipBreakpoints = tooltip.appendChild(document.createElement('div'));
  // --- end breakpoint markers ---
  tooltipHost.appendChild(tooltip);
  const refreshTooltipCount = () => {
    const count = tooltipNodeId === undefined ? undefined : renderer.getHotCount(tooltipNodeId);
    tooltipCalls.textContent = count === undefined ? 'No recorded calls' : `Recorded calls this session: ${count.toLocaleString()}`;
    if (!tooltip.hidden && tooltipPosition) moveTooltip(tooltipPosition.x, tooltipPosition.y);
  };

  // --- expand complex variables feature ---
  /** Redraws the open tooltip's variable sections, e.g. once children have arrived. */
  const refreshTooltipVariables = () => {
    if (tooltip.hidden || tooltipNodeId === undefined) {
      return;
    }
    const value = renderer.callValue(tooltipNodeId);
    renderTooltipArgs(value);
    renderTooltipLocals(value);
    if (tooltipPosition) {
      moveTooltip(tooltipPosition.x, tooltipPosition.y); // the tooltip just changed height
    }
  };
  // --- end expand complex variables feature ---

  const TOOLTIP_OFFSET = 14;
  const TOOLTIP_MARGIN = 6;
  const moveTooltip = (x: number, y: number) => {
    const maxX = tooltipHost.clientWidth - tooltip.offsetWidth - TOOLTIP_MARGIN;
    const maxY = tooltipHost.clientHeight - tooltip.offsetHeight - TOOLTIP_MARGIN;
    // Prefer below-right of the cursor; flip to the other side when it would overflow.
    let left = x + TOOLTIP_OFFSET;
    let top = y + TOOLTIP_OFFSET;
    if (left > maxX) {
      left = x - TOOLTIP_OFFSET - tooltip.offsetWidth;
    }
    if (top > maxY) {
      top = y - TOOLTIP_OFFSET - tooltip.offsetHeight;
    }
    // Final clamp covers panels too small for either side.
    tooltip.style.left = `${Math.max(TOOLTIP_MARGIN, Math.min(left, maxX))}px`;
    tooltip.style.top = `${Math.max(TOOLTIP_MARGIN, Math.min(top, maxY))}px`;
  };
  const hideTooltip = () => {
    tooltip.hidden = true;
    tooltipNodeId = undefined;
    tooltipPosition = undefined;
    renderer.hoverNode();
  };

  showNoise.addEventListener('change', () => {
    hideTooltip();
    renderer.setShowNoise(showNoise.checked);
    truncationMarkers.setShowNoise(showNoise.checked);
  });

  cy.on('mouseover', 'node', event => {
    const node = event.target.data() as GraphNode;
    tooltipNodeId = node.id;
    tooltipPosition = { ...event.renderedPosition };
    refreshTooltipCount();
    renderer.hoverNode(node.id);
    tooltipName.textContent = node.label;
    tooltipRecursion.hidden = node.recursionGroup === undefined;
    tooltipRecursion.textContent = `Recursion group ${node.recursionGroup}`;
    tooltipChokepoint.hidden = node.chokepoint !== true;
    tooltipChokepoint.textContent = 'Chokepoint: every analyzed path to the target passes through this function.';
    tooltipFile.textContent = fileName(node.file);
    tooltipLines.textContent = node.endLine > node.line
      ? `lines ${node.line}–${node.endLine}`
      : `line ${node.line}`;
    const distance = renderer.layout?.distances.get(node.id);
    tooltipDistance.textContent = distance === undefined
      ? (renderer.layout?.targetIds.size ? 'No path to target' : 'No target identified')
      : renderer.layout?.targetIds.has(node.id) ? 'Selected target' : `Longest path depth: ${distance}`;
    const element = cy.getElementById(node.id);
    const callers = element.incomers('node').length;
    const callees = element.outgoers('node').length;
    tooltipConnections.textContent = `${callers} ${callers === 1 ? 'caller' : 'callers'} · ${callees} ${callees === 1 ? 'callee' : 'callees'}`;
    renderTooltipArgs(renderer.callValue(node.id)); // call values feature
    renderTooltipLocals(renderer.callValue(node.id)); // local variables feature
    // --- breakpoint markers ---
    const breakpoints = renderer.breakpointCount(node.id);
    tooltipBreakpoints.hidden = breakpoints === 0;
    tooltipBreakpoints.textContent = `${breakpoints} ${breakpoints === 1 ? 'breakpoint' : 'breakpoints'} in this function`;
    // --- end breakpoint markers ---
    tooltip.hidden = false;
    moveTooltip(event.renderedPosition.x, event.renderedPosition.y);
  });
  cy.on('mousemove', 'node', event => {
    if (!tooltip.hidden) {
      tooltipPosition = { ...event.renderedPosition };
      moveTooltip(event.renderedPosition.x, event.renderedPosition.y);
    }
  });
  cy.on('mouseout', 'node', hideTooltip);
  // A node can vanish or move out from under a still cursor (new graph, pan, zoom, drag)
  // without Cytoscape firing mouseout, so hide on those too.
  cy.on('remove', 'node', hideTooltip);
  cy.on('viewport grab', hideTooltip);
  container.addEventListener('mouseleave', hideTooltip);
  // --- end hover tooltip feature ---

  // --- legend feature ---
  // The legend's swatch colors are read out of graphStyles() rather than repeated here,
  // so the legend can't drift from the real node/edge styles.
  const styleValue = (selector: string, property: string): string => {
    for (const block of graphStyles()) {
      if (block.selector === selector) {
        const value = ('style' in block ? block.style : block.css) as unknown as Record<string, unknown>;
        if (property in value) {
          return String(value[property]);
        }
      }
    }
    return '';
  };
  const legendColors: Record<string, string> = {
    '--pf-node-border': styleValue('node', 'border-color'),
    '--pf-path': styleValue('node.path', 'border-color'),
    '--pf-current': styleValue('node.current', 'border-color'),
    '--pf-dimmed': styleValue('.dimmed', 'opacity'),
    '--pf-edge': styleValue('edge', 'line-color'),
    '--pf-target': styleValue('node.target', 'border-color'),
    '--pf-hover-in': styleValue('edge.hover-in', 'line-color'),
    '--pf-hover-out': styleValue('edge.hover-out', 'line-color'),
    '--pf-breakpoint': BREAKPOINT_COLOR, // breakpoint markers
  };
  for (const [name, value] of Object.entries(legendColors)) {
    document.documentElement.style.setProperty(name, value);
  }
  // --- end legend feature ---
  document.getElementById('fit')!.addEventListener('click', () => {
    if (renderer.visibleNodeCount) {
      cy.fit(cy.elements(':visible'), layoutOptions.padding);
    }
  });
  const observer = new ResizeObserver(() => {
    cy.resize();
    if (suggestionsOpen) positionSuggestions();
  });
  observer.observe(container);
  window.addEventListener('message', (event: MessageEvent<GraphMessage>) => {
    const message = event.data;
    if (!message || typeof message !== 'object') {
      return;
    }
    switch (message.type) {
      case 'graph':
        truncationMarkers.setPreviews({});
        renderer.renderGraph(message.graph);
        if (!recordHost.hidden && !recordPane.isRunning) {
          vscode.postMessage({ type: 'recordSetup' }); // run & record: new graph, new program list
        }
        break;
      case 'callerPreviews':
        truncationMarkers.setPreviews(message.previews);
        break;
      case 'debugPath':
        renderer.highlightPath(message.path);
        // --- variable inspector panel --- a new pause: follow the innermost frame, which also
        // discards whatever node a manual click had pinned.
        selectForPane(message.path[message.path.length - 1]);
        // --- end variable inspector panel ---
        break;
      case 'debugClear':
        renderer.clearDebugPath();
        break;
      case 'hotCounts':
        renderer.setHotCounts(message.counts);
        renderer.setReturnValues(message.returns ?? {}); // return values feature
        refreshPane(); // variable inspector panel: the return value section
        break;
      // --- call values feature ---
      case 'callValues':
        renderer.setCallValues(message.values);
        // --- expand complex variables feature --- a new snapshot means a new pause (or a resume),
        // so every reference held here is dead; drop them rather than show a stale tree.
        childrenByRef.clear();
        requestedRefs.clear();
        refreshTooltipVariables();
        // --- end expand complex variables feature ---
        refreshPane(); // variable inspector panel: new args/locals, and stale marking on resume
        refreshWatch(); // watch variable: every value on the path just changed
        break;
      // --- expand complex variables feature ---
      case 'variableChildren':
        childrenByRef.set(message.result.ref, message.result);
        refreshTooltipVariables(); // no-op unless the tooltip is still open on that node
        refreshPane(); // variable inspector panel
        break;
      // --- end expand complex variables feature ---
      // --- run & record ---
      case 'record':
        recordPane.receive(message.event);
        break;
      // --- end run & record ---
      // --- variable card ---
      case 'variableSites':
        variablePane.setSites(message.sites);
        break;
      // --- end variable card ---
      // --- end call values feature ---
      // --- breakpoint markers ---
      case 'breakpoints':
        renderer.setBreakpoints(message.counts);
        break;
      // --- end breakpoint markers ---
    }
  });

  // --- breadcrumb feature ---
  // A second listener, registered after the renderer's, so the graph is already updated when
  // ids are resolved to labels. A new graph re-resolves the last path, like the renderer does.
  const breadcrumb = document.getElementById('breadcrumb')!;
  const pathPlaceholder = document.getElementById('path-placeholder')!;
  let breadcrumbPath: DebugPath = [];
  let pathGraph: GraphData = { nodes: [], edges: [] };
  const pathPrevious = document.getElementById('path-previous') as HTMLButtonElement;
  const pathNext = document.getElementById('path-next') as HTMLButtonElement;
  const pathLabel = document.getElementById('path-label')!;
  const returnToDebug = document.getElementById('return-to-debug') as HTMLButtonElement;
  const replayButton = document.getElementById('replay-path') as HTMLButtonElement;
  const navigation = new PathNavigation(state => {
    breadcrumbPath = state.path;
    // --- variable inspector panel ---
    // Scrubbing a recorded step: follow that step's innermost function and show what the step
    // recorded there, never the live pause's values - they belong to a different moment.
    if (state.mode === 'history') {
      selectForPane(state.path[state.path.length - 1], true, state.step); // per-step variable capture
    } else if (paneHistoryStep) {
      selectForPane(state.debugPath[state.debugPath.length - 1]); // back to the live pause
    }
    // --- end variable inspector panel ---
    pathLabel.textContent = state.label;
    pathLabel.title = state.title;
    pathPrevious.disabled = pathNext.disabled = !state.canMove;
    const history = state.hasHistory;
    pathPrevious.title = history ? 'Previous recorded step (Left arrow)' : 'Previous source path (Left arrow)';
    pathNext.title = history ? 'Next recorded step (Right arrow)' : 'Next source path (Right arrow)';
    pathPrevious.setAttribute('aria-label', history ? 'Previous recorded step' : 'Previous source path');
    pathNext.setAttribute('aria-label', history ? 'Next recorded step' : 'Next source path');
    returnToDebug.disabled = !state.canReturn;
    returnToDebug.title = state.canReturn ? 'Show the latest debug location' : 'Already showing the debug path, or no debug path is available';
    replayButton.disabled = !state.canReplay;
    replayButton.textContent = state.playing ? 'Stop' : 'Replay';
    replayButton.setAttribute('aria-pressed', String(state.playing));
    replayButton.title = state.playing ? 'Stop playback'
      : history ? 'Play the recorded steps controlled by the arrows' : 'Walk through the displayed path';
    renderer.highlightPath(state.debugPath);
    if (state.mode === 'source' || state.frame) renderer.previewPath(state.frame ?? state.path);
    renderBreadcrumb();
    syncCopyPathButton();
    // --- watch variable ---
    // Last, so paneStep (set by selectForPane above) already matches the path being watched.
    watchPath = [...state.debugPath];
    refreshWatch();
    // --- end watch variable ---
  });
  const rebuildPaths = () => {
    navigation.setGraph(pathGraph, renderer.layout?.targetIds ?? new Set(), showNoise.checked);
  };
  goToStep = index => navigation.goTo(index); // variable history
  pathPrevious.addEventListener('click', () => navigation.move(-1));
  pathNext.addEventListener('click', () => navigation.move(1));
  returnToDebug.addEventListener('click', () => navigation.returnToDebug());
  clearHighlights.addEventListener('click', () => {
    navigation.clearHighlights();
    searchInput.value = '';
    renderer.search.clear();
    closeSuggestions();
    hideTooltip();
    cy.elements().unselect();
  });
  replayButton.addEventListener('click', () => navigation.toggleReplay());
  showNoise.addEventListener('change', rebuildPaths);
  document.addEventListener('keydown', event => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const element = event.target as HTMLElement;
    if (element.closest('input, textarea, select, button, [contenteditable="true"]')) return;
    if (event.key === '/') { event.preventDefault(); searchInput.focus(); }
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault(); navigation.move(event.key === 'ArrowLeft' ? -1 : 1);
    } else if (event.key === 'Escape' && navigation.state.canReturn) {
      navigation.returnToDebug();
    }
  });
  const renderBreadcrumb = () => {
    breadcrumb.replaceChildren();
    breadcrumb.hidden = breadcrumbPath.length === 0;
    pathPlaceholder.hidden = breadcrumbPath.length > 0;
    // Any id that isn't a node in the graph (pathfinder-unmatched-frame-N placeholders, or ids
    // from a different graph) reads as "(outside graph)"; consecutive ones collapse into one crumb.
    const crumbs: { node?: GraphNode; count: number }[] = [];
    for (const id of breadcrumbPath) {
      const element = cy.getElementById(id);
      const node = element.length && element.isNode() ? element.data() as GraphNode : undefined;
      const previous = crumbs[crumbs.length - 1];
      if (!node && previous && !previous.node) {
        previous.count++;
      } else {
        crumbs.push({ node, count: 1 });
      }
    }
    crumbs.forEach(({ node, count }, index) => {
      if (index > 0) {
        const separator = breadcrumb.appendChild(document.createElement('span'));
        separator.className = 'crumb-sep';
        separator.setAttribute('aria-hidden', 'true');
        separator.textContent = '→';
      }
      const crumb = breadcrumb.appendChild(document.createElement(node ? 'button' : 'span'));
      crumb.className = node ? 'crumb' : 'crumb outside';
      crumb.textContent = node ? node.label : count > 1 ? `(outside graph ×${count})` : '(outside graph)';
      if (node) {
        (crumb as HTMLButtonElement).type = 'button';
        crumb.title = `${node.file}:${node.line}`;
        crumb.classList.toggle('is-target', renderer.layout?.targetIds.has(node.id) ?? false);
        crumb.addEventListener('click', () => {
          cy.center(cy.getElementById(node.id));
          selection.textContent = `${node.label} · ${fileName(node.file)}:${node.line}`;
          vscode.postMessage({ type: 'nodeClicked', id: node.id, file: node.file, line: node.line });
        });
      }
      if (index === crumbs.length - 1) {
        crumb.classList.add('current');
        crumb.setAttribute('aria-current', 'location');
      }
    });
    // Long chains scroll horizontally; keep the current function in view.
    breadcrumb.scrollLeft = breadcrumb.scrollWidth;
  };
  window.addEventListener('message', (event: MessageEvent<GraphMessage>) => {
    const message = event.data;
    if (!message || typeof message !== 'object') {
      return;
    }
    if (message.type === 'graph') {
      pathGraph = message.graph;
      rebuildPaths();
      // variable history: node labels come from the graph, so re-render the timeline onto it.
      variablePane.labelsChanged();
      refreshWatch();
      return;
    }
    // --- variable history ---
    // Only an ENDED session carries steps; while recording the message has just a count, which is
    // why this is a history-only feature rather than a live one.
    if (message.type === 'sessionHistory') {
      historySteps = message.state === 'ended' ? message.steps : [];
      refreshSearch(); // search by value: a finished run is what there is to search
    }
    // --- end variable history ---
    navigation.receive(message);
  });
  // --- end breadcrumb feature ---

  // --- copy path feature ---
  // The text is read from the rendered breadcrumb crumbs, so it is exactly what the breadcrumb shows
  // (same labels, same collapsed "(outside graph ×N)" crumbs). The extension writes the clipboard,
  // since clipboard access inside a webview is unreliable.
  const copyPathButton = document.getElementById('copy-path') as HTMLButtonElement;
  const syncCopyPathButton = () => {
    copyPathButton.disabled = breadcrumb.hidden;
  };
  copyPathButton.addEventListener('click', () => {
    const text = Array.from(breadcrumb.querySelectorAll('.crumb'), crumb => crumb.textContent ?? '').join(' → ');
    if (text) {
      vscode.postMessage({ type: 'copyPath', text });
    }
  });
  // Registered after the breadcrumb's listener, so the breadcrumb is already re-rendered here.
  window.addEventListener('message', syncCopyPathButton);
  syncCopyPathButton();
  // --- end copy path feature ---

  window.addEventListener('unload', () => {
    navigation.dispose();
    nodePills.dispose();
    nodeLocals.dispose(); // local variables feature
    truncationMarkers.dispose();
    if (outlineFrame !== undefined) cancelAnimationFrame(outlineFrame);
    cy.off('viewport resize position add remove style', scheduleRecursionOutlines);
    observer.disconnect();
    renderer.dispose();
    cy.destroy();
  });
  vscode.postMessage({ type: 'ready' });
}

if (typeof document !== 'undefined') {
  initializeGraphWebview();
}
