'use client';

/**
 * Whether an export runs, for every export menu there is: the workspace shows
 * one in the split header and another in the full-screen header.
 */
import { create } from 'zustand';

const useExportBusyStore = create(() => ({ busy: false }));

export const isExportBusy = (): boolean => useExportBusyStore.getState().busy;
export const setExportBusy = (busy: boolean): void => useExportBusyStore.setState({ busy });
export const useExportBusy = (): boolean => useExportBusyStore((s) => s.busy);
