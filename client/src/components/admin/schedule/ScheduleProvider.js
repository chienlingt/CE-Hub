// The ONLY file in this feature permitted to import from services/schedule/.
// Guard that in review: it is what keeps the mock/live swap free.
//
// Three contexts, deliberately:
//   State   — the store. Changes on every data change.
//   Actions — stable dispatchers. Buttons and drag handles subscribe here and
//             so never re-render when data changes.
//   Drag    — the in-flight drag, written on every pointer move. Isolated so a
//             drag does not re-render ~200 order cards.

import React, {
  createContext, useCallback, useContext, useEffect, useMemo, useReducer, useRef, useState,
} from 'react';
import { useSearchParams } from 'react-router-dom';
import { getScheduleGateway } from '../../../services/schedule';
import { scheduleReducer, initialScheduleState, ACTIONS } from './scheduleReducer';
import { buildWorkingRange, startOfWorkWeek, addDays } from '../../../utils/schedule/weekRange';
import { todayLocalDateKey } from '../../../utils/dateKey';

const ScheduleStateContext = createContext(null);
const ScheduleActionsContext = createContext(null);
const DragContext = createContext(null);

export function useScheduleState() {
  const ctx = useContext(ScheduleStateContext);
  if (!ctx) throw new Error('useScheduleState must be used inside <ScheduleProvider>');
  return ctx;
}

export function useScheduleActions() {
  const ctx = useContext(ScheduleActionsContext);
  if (!ctx) throw new Error('useScheduleActions must be used inside <ScheduleProvider>');
  return ctx;
}

export function ScheduleProvider({ children, anchorDateKey = null }) {
  const [searchParams] = useSearchParams();
  const [state, dispatch] = useReducer(scheduleReducer, initialScheduleState);
  const [drag, setDrag] = useState({ activeId: null, overId: null, verdict: null });

  const scenario = searchParams.get('scenario') ?? null;
  // Anchored on the Monday, so stepping a day at a time within the week does
  // not reload it (and does not throw away a drag in progress).
  const requested = anchorDateKey ?? searchParams.get('date') ?? todayLocalDateKey();
  const anchor = startOfWorkWeek(requested) || requested;

  // Resolved per render but stable in practice; the gateway modules are singletons.
  const { gateway, source, blocked } = useMemo(
    () => getScheduleGateway(searchParams),
    [searchParams],
  );

  // A drag or an uncommitted draft must suppress background refreshes, or a
  // poll will clobber half-finished work. Held in a ref so the loader closure
  // always sees the current value without re-subscribing.
  const busyRef = useRef(false);
  busyRef.current = Boolean(drag.activeId) || state.draft.dirty || state.draft.committing;

  const load = useCallback(async ({ merge = false } = {}) => {
    // Seven days, Monday to Sunday: weekends are delivery days like any other.
    const range = buildWorkingRange(anchor, { days: 7, skipWeekend: false });
    if (!merge) dispatch({ type: ACTIONS.LOAD_START });
    try {
      const snapshot = await gateway.loadSnapshot({
        startDateKey: range.startDateKey,
        endDateKey: range.endDateKey,
        scenario,
      });
      dispatch({
        type: merge ? ACTIONS.MERGE_SNAPSHOT : ACTIONS.LOAD_SUCCESS,
        payload: { ...snapshot, range: snapshot.range ?? range, source },
      });
      // Run lines, deferral reasons and warnings; the Board works without
      // them. Through a week past today, so the advance check's dates show.
      const weekAhead = addDays(todayLocalDateKey(), 8);
      gateway.planStatus(range.startDateKey, range.endDateKey > weekAhead ? range.endDateKey : weekAhead)
        .then(status => dispatch({ type: ACTIONS.SET_PLAN_STATUS, payload: status }))
        .catch(err => console.warn('[schedule] plan status unavailable:', err?.message ?? err));
    } catch (err) {
      dispatch({ type: ACTIONS.LOAD_ERROR, payload: { message: err?.message ?? String(err) } });
    }
  }, [gateway, anchor, scenario, source]);

  useEffect(() => { load(); }, [load]);

  // Config lives outside the snapshot so changing a grace period doesn't reload
  // the week.
  useEffect(() => {
    let mounted = true;
    gateway.loadConfig()
      .then(config => { if (mounted) dispatch({ type: ACTIONS.PATCH_CONFIG, payload: config }); })
      .catch((err) => {
        // Defaults stay in the reducer for the board's rules, but the Settings
        // screen must not present them as stored values.
        if (mounted) dispatch({ type: ACTIONS.PATCH_CONFIG, payload: { configScope: 'error', configError: err?.message ?? String(err) } });
      });
    return () => { mounted = false; };
  }, [gateway]);

  const actions = useMemo(() => ({
    refresh: () => load({ merge: true }),
    reload: () => load(),

    /** Does NOT validate — the caller runs validateAssignment first. */
    stageMove: (orderId, toSlotId, toIndex = null) =>
      dispatch({ type: ACTIONS.STAGE_MOVE, payload: { orderId, toSlotId, toIndex } }),

    unstageMove: (orderId) => dispatch({ type: ACTIONS.UNSTAGE_MOVE, payload: { orderId } }),
    clearDraft: () => dispatch({ type: ACTIONS.CLEAR_DRAFT }),

    commitDraft: async (moves) => {
      if (!moves?.length) return { applied: [], rejected: [] };
      dispatch({ type: ACTIONS.COMMIT_START });
      try {
        const result = await gateway.commitMoves(moves);
        dispatch({ type: ACTIONS.COMMIT_RESULT, payload: result });
        return result;
      } catch (err) {
        const rejected = moves.map(m => ({
          orderId: m.orderId, code: 'COMMIT_FAILED', message: err?.message ?? String(err),
        }));
        dispatch({ type: ACTIONS.COMMIT_RESULT, payload: { applied: [], rejected } });
        return { applied: [], rejected };
      }
    },

    /**
     * Saves a partial config. Not optimistic: the server validates, so the
     * screen shows what was actually stored. Rejects with `fieldErrors` so the
     * form can show them; resolves to the saved config (with `saveWarnings`).
     */
    patchConfig: async (patch) => {
      const saved = await gateway.saveConfig(patch);
      dispatch({ type: ACTIONS.PATCH_CONFIG, payload: saved });
      return saved;
    },

    reloadConfig: async () => {
      const config = await gateway.loadConfig();
      dispatch({ type: ACTIONS.PATCH_CONFIG, payload: config });
      return config;
    },

    /** B.1 planning run for one date (commits), then reloads the week. */
    planDate: async (dateKey) => {
      const result = await gateway.planDate(dateKey);
      await load({ merge: true });
      return result;
    },

    /** Confirms an Odoo appointment held by the booking-time checks. */
    confirmAppointment: async (orderId, note = '') => {
      const order = await gateway.confirmAppointment(orderId, note);
      await load({ merge: true });
      return order;
    },

    /** Creates a lorry's slot in a window; resolves to the slot id. */
    createSlot: async (args) => {
      const slot = await gateway.createSlot(args);
      dispatch({ type: ACTIONS.ADD_SLOT, payload: slot });
      return slot.id;
    },

    /** Advisory only: asks the gateway, touches no state. */
    recommendSlots: (input) => gateway.recommendSlots(input),
    listRecommendItems: () => gateway.listRecommendItems(),
    searchAddresses: (query) => gateway.searchAddresses(query),
    checkAddress: (address) => gateway.checkAddress(address),

    approveOrders: async (orderIds) => {
      const result = await gateway.approveOrders(orderIds);
      if (result.applied.length) {
        dispatch({
          type: ACTIONS.SET_APPROVAL,
          payload: { orderIds: result.applied, assignmentStatus: 'approved' },
        });
      }
      return result;
    },

    unapproveOrders: async (orderIds) => {
      const result = await gateway.unapproveOrders(orderIds);
      if (result.applied.length) {
        dispatch({
          type: ACTIONS.SET_APPROVAL,
          payload: { orderIds: result.applied, assignmentStatus: 'assigned' },
        });
      }
      return result;
    },

    rejectOrders: async (orderIds, reason) => {
      const result = await gateway.rejectOrders(orderIds, reason);
      if (result.applied.length) {
        dispatch({
          type: ACTIONS.SET_APPROVAL,
          payload: { orderIds: result.applied, assignmentStatus: 'rejected', rejectReason: reason },
        });
      }
      return result;
    },

    setDrag,
  }), [gateway, load]);

  const stateValue = useMemo(
    () => ({ ...state, source, liveBlocked: blocked, busy: busyRef.current }),
    [state, source, blocked],
  );

  return (
    <ScheduleStateContext.Provider value={stateValue}>
      <ScheduleActionsContext.Provider value={actions}>
        <DragContext.Provider value={drag}>
          {children}
        </DragContext.Provider>
      </ScheduleActionsContext.Provider>
    </ScheduleStateContext.Provider>
  );
}

export default ScheduleProvider;
