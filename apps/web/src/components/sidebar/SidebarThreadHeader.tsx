import { AssistantThreadButton } from "../GeneralThread";
import { useGT } from "gt-react";
import { HistoryIcon, LoaderCircleIcon, SearchIcon, SquarePenIcon, XIcon } from "lucide-react";
import {
  type ComponentProps,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type RefObject,
} from "react";

import { useResponsiveSearchInput } from "./useResponsiveSearchInput";

import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { SidebarInput, SidebarMenuButton } from "../ui/sidebar";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Menu, MenuTrigger, MenuPopup, MenuItem, MenuItemLabel, MenuSeparator } from "../ui/menu";
import { useSearchQueryHistoryStore } from "../../searchQueryHistoryStore";

export interface SidebarThreadHeaderProps {
  hasProjects: boolean;
  projectScope: ReactNode;
  onNewThread: (event: ReactMouseEvent) => void;
  newThreadDisabled: boolean;
  newThreadShortcutLabel: string | null | undefined;
  newThreadInProjectShortcutLabel: string | null | undefined;
  showNewThreadInProjectHint: boolean;
  searchInputRef: RefObject<HTMLInputElement | null>;
  searchQuery: string;
  onSearchQueryChange: (value: string) => void;
  onSearchKeyDown: (event: ReactKeyboardEvent<HTMLInputElement>, clearSearch: () => void) => void;
  isSearching: boolean;
  searchResultCount: number;
  activeSearchResultIndex: number;
  onClearSearch: () => void;
  /** Mesura: sits at the right inside the Search field, before the clear X. */
  renderSearchFieldAccessory?: (query: string) => ReactNode;
}

export function SidebarThreadHeader({
  hasProjects,
  projectScope,
  onNewThread,
  newThreadDisabled,
  newThreadShortcutLabel,
  newThreadInProjectShortcutLabel,
  showNewThreadInProjectHint,
  searchInputRef,
  searchQuery,
  onSearchQueryChange,
  onSearchKeyDown,
  isSearching,
  searchResultCount,
  activeSearchResultIndex,
  onClearSearch,
  renderSearchFieldAccessory,
}: SidebarThreadHeaderProps) {
  const input = useResponsiveSearchInput(searchQuery, onSearchQueryChange);
  const gt = useGT();
  const history = useSearchQueryHistoryStore();
  const resultsVisible = isSearching && searchResultCount > 0;
  // Shrinking results can remove the active option; never leave aria-activedescendant pointing at it.
  const activeResultExists =
    !input.isPending && resultsVisible && activeSearchResultIndex < searchResultCount;
  const newThreadLabel = newThreadShortcutLabel
    ? gt`New thread (${{ shortcut: newThreadShortcutLabel }})`
    : gt`New thread`;

  return (
    <div className="isolate flex flex-wrap items-center justify-end gap-1">
      {/* Mesura: upstream's focus state without its `redesign:` gate. `threadSearch.toggle`
          lands here from anywhere, and an unmarked field made the command look dead. */}
      {/* Let the shortcuts wrap before the history, agent and clear buttons squeeze the input to zero. */}
      <div className="flex h-8 flex-1 items-center gap-1.5 rounded-md px-2 py-1.5 text-sm font-medium text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-within:bg-sidebar-row-hover focus-within:text-sidebar-foreground focus-within:ring-1 focus-within:ring-inset focus-within:ring-ring/70">
        <span className="relative size-4 shrink-0 text-(--sidebar-icon-color)">
          <SearchIcon
            className={cn(
              "size-4 transition-opacity duration-0",
              input.isPending && "opacity-0 delay-150",
            )}
          />
          <LoaderCircleIcon
            aria-hidden="true"
            className={cn(
              "absolute inset-0 size-4 transition-opacity duration-0",
              input.isPending ? "animate-spin opacity-100 delay-150" : "opacity-0",
            )}
          />
        </span>
        <SidebarInput
          ref={searchInputRef}
          nativeInput
          type="search"
          value={input.value}
          onChange={(event) => input.onChange(event.currentTarget.value)}
          aria-busy={input.isPending}
          onKeyDown={(event) => onSearchKeyDown(event, () => input.onChange("", onClearSearch))}
          placeholder={gt({ context: "search field placeholder" })`Search`}
          aria-label={gt`Search threads`}
          // Mesura: Down from the empty field enters the thread list (sidebarThreadViewport.ts).
          data-mesura-thread-search=""
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={resultsVisible}
          aria-controls={resultsVisible ? "sidebar-thread-search-results" : undefined}
          aria-activedescendant={
            activeResultExists
              ? `sidebar-thread-search-result-${activeSearchResultIndex}`
              : undefined
          }
          className="w-0 min-w-12 flex-1"
        />
        {renderSearchFieldAccessory?.(input.value)}
        {history.queries.length > 0 ? (
          <Menu>
            <MenuTrigger
              render={
                <Button size="icon-micro" variant="ghost-muted" aria-label={gt`Recent searches`} />
              }
            >
              <HistoryIcon className="size-3" />
            </MenuTrigger>
            <MenuPopup align="end" finalFocus={searchInputRef}>
              {history.queries.map((query) => (
                <MenuItem key={query} onClick={() => input.onChange(query)}>
                  <MenuItemLabel>{query}</MenuItemLabel>
                </MenuItem>
              ))}
              <MenuSeparator />
              <MenuItem
                onClick={() => {
                  input.onChange("", onClearSearch);
                  history.clear();
                }}
              >
                <MenuItemLabel>{gt`Clear search history`}</MenuItemLabel>
              </MenuItem>
            </MenuPopup>
          </Menu>
        ) : null}
        {input.value.trim().length > 0 ? (
          <Button
            type="button"
            size="icon-micro"
            variant="ghost-muted"
            className="shrink-0"
            aria-label={gt`Clear thread search`}
            onClick={() => {
              input.onChange("", onClearSearch);
              searchInputRef.current?.focus();
            }}
          >
            <XIcon className="size-3" />
          </Button>
        ) : null}
      </div>
      <div className="flex shrink-0 items-center">
        <AssistantThreadButton kosmos />
        <AssistantThreadButton />
        {hasProjects ? projectScope : null}
        <SidebarHeaderIconButton
          label={gt`New thread`}
          tooltip={
            showNewThreadInProjectHint ? (
              <span className="flex flex-col gap-0.5">
                <span>{newThreadLabel}</span>
                <span className="text-muted-foreground">
                  {newThreadInProjectShortcutLabel
                    ? gt`New thread in current project: Shift+click (${{ shortcut: newThreadInProjectShortcutLabel }})`
                    : gt`New thread in current project: Shift+click`}
                </span>
              </span>
            ) : (
              newThreadLabel
            )
          }
          disabled={newThreadDisabled}
          onClick={onNewThread}
        >
          <SquarePenIcon />
        </SidebarHeaderIconButton>
      </div>
    </div>
  );
}

export function SidebarHeaderIconButton({
  label,
  tooltip = label,
  className,
  children,
  ...rest
}: {
  label: string;
  tooltip?: ReactNode;
  className?: string | undefined;
  children?: ReactNode;
} & Omit<
  ComponentProps<typeof SidebarMenuButton>,
  "children" | "className" | "tooltip" | "isActive" | "aria-label"
>) {
  return (
    <SharedTooltipTrigger
      render={
        <SidebarMenuButton
          size="icon"
          type="button"
          aria-label={label}
          {...rest}
          className={cn("relative size-7 shrink-0 not-pointer-fine:overflow-visible", className)}
        />
      }
      label={tooltip}
    >
      {children}
      <span
        aria-hidden
        className="absolute left-1/2 top-1/2 -z-10 size-[max(100%,3rem)] -translate-1/2 pointer-fine:hidden"
      />
    </SharedTooltipTrigger>
  );
}
