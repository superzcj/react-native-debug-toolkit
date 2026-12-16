import type { LogLevelFilter } from '../../utils/logSeverity';

export interface PanelFilterState {
  searchQuery: string;
  filterBad: boolean;
  searchExpanded: boolean;
  levelFilter?: LogLevelFilter;
  foldDebug?: boolean;
  foldPoll?: boolean;
}

export type PanelFilterAction =
  | { type: 'set-query'; query: string }
  | { type: 'set-bad'; bad: boolean }
  | { type: 'set-search-expanded'; expanded: boolean }
  | { type: 'set-level'; level: LogLevelFilter }
  | { type: 'set-fold-debug'; fold: boolean }
  | { type: 'set-fold-poll'; fold: boolean }
  | { type: 'reset' };

export const INITIAL_PANEL_FILTER_STATE: PanelFilterState = {
  searchQuery: '',
  filterBad: false,
  searchExpanded: false,
};

export function resolvePanelLevelFilter(state: PanelFilterState): LogLevelFilter {
  return state.levelFilter ?? 'info';
}

export function resolvePanelFoldDebug(state: PanelFilterState): boolean {
  return state.foldDebug ?? true;
}

export function resolvePanelFoldPoll(state: PanelFilterState): boolean {
  return state.foldPoll ?? true;
}

export function panelFilterReducer(
  state: PanelFilterState,
  action: PanelFilterAction,
): PanelFilterState {
  switch (action.type) {
    case 'set-query':
      return { ...state, searchQuery: action.query };
    case 'set-bad':
      return { ...state, filterBad: action.bad };
    case 'set-search-expanded':
      return { ...state, searchExpanded: action.expanded };
    case 'set-level':
      return {
        ...state,
        levelFilter: action.level,
        filterBad: action.level === 'error',
      };
    case 'set-fold-debug':
      return { ...state, foldDebug: action.fold };
    case 'set-fold-poll':
      return { ...state, foldPoll: action.fold };
    case 'reset':
      return INITIAL_PANEL_FILTER_STATE;
  }
}

type PanelFilterDispatch = (action: PanelFilterAction) => void;

/** FloatPanelView tab-switch call site: reset filters (incl. searchExpanded) then change tab. */
export function changeTabWithFilterReset(
  dispatch: PanelFilterDispatch,
  setActiveTabName: (name: string) => void,
  name: string,
): void {
  dispatch({ type: 'reset' });
  setActiveTabName(name);
}

/** FloatPanelView Clear All call site: reset filters (incl. searchExpanded) then clear features. */
export function clearAllWithFilterReset(
  dispatch: PanelFilterDispatch,
  onClearAll: () => void,
): void {
  dispatch({ type: 'reset' });
  onClearAll();
}
