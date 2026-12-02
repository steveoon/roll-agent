import { getCatalogSearchMatches, getCatalogSearchResults } from "../lib/catalog-search.ts";
import { isConfigTargetHighlighted } from "../lib/navigation-state.ts";
import type { NavigationTarget, RollConfigCatalog } from "../types.ts";

interface NavigationProps {
  readonly catalog: RollConfigCatalog;
  readonly active: NavigationTarget;
  readonly query: string;
  readonly disabled: boolean;
  readonly companionAvailable: boolean;
  readonly companionActive: boolean;
  readonly scheduleAvailable: boolean;
  readonly scheduleActive: boolean;
  readonly pendingScheduleApprovals?: number;
  readonly onQueryChange: (query: string) => void;
  readonly onNavigate: (target: NavigationTarget, focusPath?: readonly string[]) => void;
  readonly onOpenCompanion: () => void;
  readonly onOpenSchedule: () => void;
}

export function Navigation({
  catalog,
  active,
  query,
  disabled,
  companionAvailable,
  companionActive,
  scheduleAvailable,
  scheduleActive,
  pendingScheduleApprovals = 0,
  onQueryChange,
  onNavigate,
  onOpenCompanion,
  onOpenSchedule,
}: NavigationProps) {
  const { rollModules, agents: agentModules } = getCatalogSearchMatches(catalog, query);
  const searchResults = getCatalogSearchResults(catalog, query);
  const searching = query.trim().length > 0;
  const overlayActive = companionActive || scheduleActive;
  return (
    <nav className="side-navigation" aria-label="配置模块">
      <div className="search-box">
        <span aria-hidden="true">⌕</span>
        <label className="sr-only" htmlFor="config-search">
          搜索配置
        </label>
        <input
          id="config-search"
          name="config-search"
          type="search"
          value={query}
          placeholder={disabled ? "切换到 FORM 后搜索" : "搜索用途 / 配置名 / key…"}
          autoComplete="off"
          disabled={disabled}
          onChange={(event) => onQueryChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape") onQueryChange("");
          }}
        />
        <kbd>⌘/Ctrl K</kbd>
      </div>

      <div className="nav-scroll-region">
        {searching ? (
          <>
            <NavSectionLabel label="SEARCH RESULTS" count={searchResults.length} />
            <div className="nav-list">
              {searchResults.map((result, index) => (
                <button
                  key={`${result.path.join(".")}-${String(index)}`}
                  type="button"
                  disabled={disabled}
                  title={result.path.join(".")}
                  onClick={() => onNavigate(result.target, result.focusPath)}
                >
                  <span className="nav-index">{String(index + 1).padStart(2, "0")}</span>
                  <span>
                    <strong>{result.title}</strong>
                    <small>{result.description ?? result.path.join(".")}</small>
                  </span>
                  <span className="nav-arrow" aria-hidden="true">
                    →
                  </span>
                </button>
              ))}
            </div>
            {searchResults.length === 0 && (
              <div className="nav-empty">没有匹配“{query}”的配置项。</div>
            )}
          </>
        ) : (
          <>
            <NavSectionLabel label="ROLL CORE" count={rollModules.length} />
            <div className="nav-list">
              {rollModules.map(([key, node], index) => {
                const target: NavigationTarget = { type: "roll", key };
                const targetActive = isConfigTargetHighlighted(active, target, overlayActive);
                return (
                  <button
                    key={key}
                    className={targetActive ? "active" : ""}
                    type="button"
                    disabled={disabled}
                    aria-current={targetActive ? "page" : undefined}
                    onClick={() => onNavigate(target)}
                  >
                    <span className="nav-index">{String(index + 1).padStart(2, "0")}</span>
                    <span>
                      <strong>{node.title}</strong>
                      <small>{key}</small>
                    </span>
                    <span className="nav-arrow" aria-hidden="true">
                      →
                    </span>
                  </button>
                );
              })}
            </div>

            <NavSectionLabel label="SUBAGENT ENV" count={agentModules.length} />
            <div className="nav-list agent-nav-list">
              {agentModules.map((agent, index) => {
                const target: NavigationTarget = { type: "agent", name: agent.name };
                const targetActive = isConfigTargetHighlighted(active, target, overlayActive);
                return (
                  <button
                    key={agent.name}
                    className={targetActive ? "active" : ""}
                    type="button"
                    disabled={disabled}
                    aria-current={targetActive ? "page" : undefined}
                    onClick={() => onNavigate(target)}
                  >
                    <span className="nav-index">A{String(index + 1).padStart(2, "0")}</span>
                    <span>
                      <strong>{agent.name}</strong>
                      <small>{formatOwnership(agent.ownership)}</small>
                    </span>
                    <span className="nav-arrow" aria-hidden="true">
                      →
                    </span>
                  </button>
                );
              })}
            </div>

            {rollModules.length === 0 && agentModules.length === 0 && (
              <div className="nav-empty">没有可配置的模块。</div>
            )}

            {companionAvailable && (
              <>
                <NavSectionLabel label="COMPANION" count={1} />
                <div className="nav-list">
                  <button
                    className={companionActive ? "active" : ""}
                    type="button"
                    aria-current={companionActive ? "page" : undefined}
                    onClick={onOpenCompanion}
                  >
                    <span className="nav-index">C1</span>
                    <span>
                      <strong>Companion 管理</strong>
                      <small>绑定 / 服务 / 日志</small>
                    </span>
                    <span className="nav-arrow" aria-hidden="true">
                      →
                    </span>
                  </button>
                </div>
              </>
            )}
            {scheduleAvailable && (
              <>
                <NavSectionLabel label="SCHEDULER" count={1} />
                <div className="nav-list">
                  <button
                    className={scheduleActive ? "active" : ""}
                    type="button"
                    aria-current={scheduleActive ? "page" : undefined}
                    onClick={onOpenSchedule}
                  >
                    <span className="nav-index">S1</span>
                    <span>
                      <strong>定时任务管理</strong>
                      <small>
                        {pendingScheduleApprovals > 0
                          ? `${String(pendingScheduleApprovals)} 项待确认 · 任务 / 运行`
                          : "任务 / 运行 / 服务"}
                      </small>
                    </span>
                    {pendingScheduleApprovals > 0 ? (
                      <span
                        className="schedule-pill warn nav-approval-badge"
                        aria-label={`${String(pendingScheduleApprovals)} 项待确认`}
                      >
                        {String(pendingScheduleApprovals)}
                      </span>
                    ) : (
                      <span className="nav-arrow" aria-hidden="true">
                        →
                      </span>
                    )}
                  </button>
                </div>
              </>
            )}
          </>
        )}
      </div>
      <div className="nav-footnote">
        <span className="status-light" />
        <span>LOCAL ONLY</span>
        <small>127.0.0.1</small>
      </div>
    </nav>
  );
}

function NavSectionLabel({ label, count }: { readonly label: string; readonly count: number }) {
  return (
    <div className="nav-section-label">
      <span>{label}</span>
      <span>{String(count).padStart(2, "0")}</span>
    </div>
  );
}

function formatOwnership(ownership: string): string {
  return ownership.replace("-", " ").toUpperCase();
}
