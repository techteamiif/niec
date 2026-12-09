import { useCallback, useState } from "react";

export type BulkUserFilters = {
  search: string;
  stage: string;
  membership_status: string;
  tier: string;
  tag: string;
  organisation_type: string;
};

export type BulkSelection =
  | { mode: "ids"; ids: Set<string> }
  | { mode: "all_matching"; filters: BulkUserFilters; excluded_ids: Set<string> };

export function useBulkSelection() {
  const [selection, setSelection] = useState<BulkSelection>(() => ({
    mode: "ids",
    ids: new Set(),
  }));

  const clear = useCallback(() => {
    setSelection({ mode: "ids", ids: new Set() });
  }, []);

  const isSelected = useCallback(
    (id: string) =>
      selection.mode === "ids" ? selection.ids.has(id) : !selection.excluded_ids.has(id),
    [selection],
  );

  const setUsersSelected = useCallback((ids: string[], selected: boolean) => {
    setSelection((current) => {
      if (current.mode === "ids") {
        const next = new Set(current.ids);
        ids.forEach((id) => (selected ? next.add(id) : next.delete(id)));
        return { mode: "ids", ids: next };
      }

      const excluded = new Set(current.excluded_ids);
      ids.forEach((id) => (selected ? excluded.delete(id) : excluded.add(id)));
      return { ...current, excluded_ids: excluded };
    });
  }, []);

  const selectAllMatching = useCallback((filters: BulkUserFilters) => {
    setSelection({ mode: "all_matching", filters, excluded_ids: new Set() });
  }, []);

  const count = useCallback(
    (matchingCount: number) =>
      selection.mode === "ids"
        ? selection.ids.size
        : Math.max(0, matchingCount - selection.excluded_ids.size),
    [selection],
  );

  return {
    selection,
    isSelected,
    setUsersSelected,
    selectAllMatching,
    clear,
    count,
  };
}
