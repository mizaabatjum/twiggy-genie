export type ActiveModal =
  | { kind: 'preferences' }
  | { kind: 'groupOrder' }
  | { kind: 'orders' }
  | { kind: 'account' }
  | { kind: 'picker'; msgId: string }
  | null;

export type ActiveDrawer = 'cart' | 'leftRail' | null;
export type ActiveMenu = 'account' | 'threads' | null;

export interface OverlayState {
  modal: ActiveModal;
  drawer: ActiveDrawer;
  menu: ActiveMenu;
}

export const INITIAL_OVERLAY_STATE: OverlayState = {
  modal: null,
  drawer: null,
  menu: null
};

export type OverlayAction =
  | { type: 'OPEN_MODAL'; modal: Exclude<ActiveModal, null> }
  | { type: 'CLOSE_MODAL'; kind?: Exclude<ActiveModal, null>['kind'] }
  | { type: 'OPEN_DRAWER'; drawer: Exclude<ActiveDrawer, null> }
  | { type: 'CLOSE_DRAWER'; drawer?: Exclude<ActiveDrawer, null> }
  | { type: 'TOGGLE_DRAWER'; drawer: Exclude<ActiveDrawer, null> }
  | { type: 'OPEN_MENU'; menu: Exclude<ActiveMenu, null> }
  | { type: 'CLOSE_MENU'; menu?: Exclude<ActiveMenu, null> }
  | { type: 'TOGGLE_MENU'; menu: Exclude<ActiveMenu, null> }
  | { type: 'CLOSE_ALL' };

export function overlayReducer(state: OverlayState, action: OverlayAction): OverlayState {
  switch (action.type) {
    case 'OPEN_MODAL':
      return { ...state, modal: action.modal, menu: null };
    case 'CLOSE_MODAL':
      if (!action.kind || state.modal?.kind === action.kind) {
        return state.modal === null ? state : { ...state, modal: null };
      }
      return state;
    case 'OPEN_DRAWER':
      return state.drawer === action.drawer ? state : { ...state, drawer: action.drawer };
    case 'CLOSE_DRAWER':
      if (!action.drawer || state.drawer === action.drawer) {
        return state.drawer === null ? state : { ...state, drawer: null };
      }
      return state;
    case 'TOGGLE_DRAWER':
      return { ...state, drawer: state.drawer === action.drawer ? null : action.drawer };
    case 'OPEN_MENU':
      return state.menu === action.menu ? state : { ...state, menu: action.menu };
    case 'CLOSE_MENU':
      if (!action.menu || state.menu === action.menu) {
        return state.menu === null ? state : { ...state, menu: null };
      }
      return state;
    case 'TOGGLE_MENU':
      return { ...state, menu: state.menu === action.menu ? null : action.menu };
    case 'CLOSE_ALL':
      if (state.modal === null && state.drawer === null && state.menu === null) {
        return state;
      }
      return INITIAL_OVERLAY_STATE;
  }
}

export function hasOpenOverlay(state: OverlayState): boolean {
  return state.modal !== null || state.drawer !== null || state.menu !== null;
}
