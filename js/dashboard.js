document.addEventListener("DOMContentLoaded", function() {
  function numericOption(value, fallback) {
    var parsed = typeof value === "number" ? value : parseFloat(value);
    return isFinite(parsed) ? parsed : fallback;
  }


  function applyCssVars(options) {
    var itemPadding = numericOption(options.itemPaddingPx, 10);
    var itemVerticalSpace = numericOption(options.itemVerticalSpacePx, 0);
    var style = document.documentElement.style;
    style.setProperty("--font-size", numericOption(options.fontSizePx, 12) + "px");
    style.setProperty("--item-padding-v", Math.max(itemPadding, 0) + "px");
    style.setProperty("--item-padding-v-adjust", Math.min(itemPadding, 0) + "px");
    style.setProperty("--item-spacing", numericOption(options.itemSpacingPx, 8) + "px");
    style.setProperty("--item-v-space", Math.max(itemVerticalSpace, 0) + "px");
    style.setProperty("--item-v-space-adjust", Math.min(itemVerticalSpace, 0) + "px");
    style.setProperty("--extension-icon-size", numericOption(options.extensionIconSizePx, 16) + "px");
    style.setProperty("--popup-width", numericOption(options.popupWidthPx, 380) + "px");
  }

  function GroupEditor(group) {
    var self = this;
    self.id = ko.observable(group.id || ExtensityStorage.makeId("group"));
    self.name = ko.observable(group.name || "");
    self.color = ko.observable(group.color || "#516C97");
    self.fixed = ko.observable(!!group.fixed);
    self.extensionIds = ko.observableArray(group.extensionIds || []);

    self.toJS = function() {
      return {
        color: self.color(),
        extensionIds: ExtensityStorage.uniqueArray(self.extensionIds()),
        fixed: self.fixed(),
        id: self.id(),
        name: (self.name() || "").trim() || "Untitled Group"
      };
    };
  }

  function selectionSummary(names) {
    var list = (Array.isArray(names) ? names : []).filter(Boolean).slice().sort(function(left, right) {
      return left.localeCompare(right);
    }).map(function(name) {
      return ExtensityUtils.isolateText(name);
    });
    if (!list.length) {
      return "No extensions selected";
    }
    if (list.length === 1) {
      return list[0];
    }
    if (list.length === 2) {
      return list[0] + ", " + list[1];
    }
    return list[0] + ", " + list[1] + " +" + (list.length - 2);
  }

  function RuleEditor(rule, extensions) {
    var self = this;
    var extensionList = Array.isArray(extensions) ? extensions.slice() : [];
    var lookupName = function(id) {
      var match = extensionList.find(function(extension) {
        return extension.id === id;
      });
      return match ? (match.alias || match.name) : id;
    };
    self.id = ko.observable(rule.id || ExtensityStorage.makeId("rule"));
    self.name = ko.observable(rule.name || "");
    self.urlPattern = ko.observable(rule.urlPattern || "");
    self.matchMethod = ko.observable(rule.matchMethod || "wildcard");
    self.active = ko.observable(rule.active !== false);
    self.enableIds = ko.observableArray(rule.enableIds || []);
    self.disableIds = ko.observableArray(rule.disableIds || []);
    self.enableFilter = ko.observable("");
    self.disableFilter = ko.observable("");
    self.showEnable = ko.observable(false);
    self.showDisable = ko.observable(false);
    self.availableExtensions = ko.observableArray(extensionList);
    self.isDraft = ko.observable(!!rule.isDraft);
    self.draftHost = ko.observable(rule.draftHost || "");
    self.draftWww = ko.observable(!!rule.draftWww);
    self.draftWwwLabel = ko.pureComputed(function() {
      var host = self.draftHost();
      return host ? "Also match www." + host : "Also match the www. variant";
    });

    self.toggleEnableList = function() {
      self.showEnable(!self.showEnable());
    };

    self.toggleDisableList = function() {
      self.showDisable(!self.showDisable());
    };

    self.enableSummary = ko.pureComputed(function() {
      return selectionSummary((self.enableIds() || []).map(function(id) {
        return lookupName(id);
      }));
    });

    self.disableSummary = ko.pureComputed(function() {
      return selectionSummary((self.disableIds() || []).map(function(id) {
        return lookupName(id);
      }));
    });

    self.enableToggleLabel = ko.pureComputed(function() {
      return self.showEnable() ? "Hide list" : "Edit list";
    });

    self.disableToggleLabel = ko.pureComputed(function() {
      return self.showDisable() ? "Hide list" : "Edit list";
    });

    self.filteredEnableExtensions = ko.pureComputed(function() {
      var normalized = String(self.enableFilter() || "").trim().toLowerCase();
      return self.availableExtensions().filter(function(extension) {
        if (!normalized) {
          return true;
        }
        var name = String(extension.name || "").toLowerCase();
        var alias = String(extension.alias || "").toLowerCase();
        return name.indexOf(normalized) !== -1 || alias.indexOf(normalized) !== -1;
      });
    });

    self.filteredDisableExtensions = ko.pureComputed(function() {
      var normalized = String(self.disableFilter() || "").trim().toLowerCase();
      return self.availableExtensions().filter(function(extension) {
        if (!normalized) {
          return true;
        }
        var name = String(extension.name || "").toLowerCase();
        var alias = String(extension.alias || "").toLowerCase();
        return name.indexOf(normalized) !== -1 || alias.indexOf(normalized) !== -1;
      });
    });

    self.isSelected = ko.observable(false);
    self.peerRules = ko.observableArray([]);
    self.duplicatePatternNote = ko.pureComputed(function() {
      var pattern = (self.urlPattern() || "").trim();
      if (!pattern) {
        return "";
      }
      var ownId = self.id();
      var hasDuplicate = self.peerRules().some(function(peer) {
        if (!peer || peer === self || peer.id() === ownId) {
          return false;
        }
        return (peer.urlPattern() || "").trim() === pattern;
      });
      return hasDuplicate ? "A rule already covers this pattern." : "";
    });

    self.toJS = function() {
      return {
        active: self.active(),
        disableIds: ExtensityStorage.uniqueArray(self.disableIds()),
        enableIds: ExtensityStorage.uniqueArray(self.enableIds()),
        id: self.id(),
        matchMethod: self.matchMethod(),
        name: (self.name() || "").trim() || "Untitled Rule",
        urlPattern: (self.urlPattern() || "").trim()
      };
    };
  }

  var DRAFT_HASH_MAX = 512;
  var DRAFT_PATTERN_SAFE = /^[A-Za-z0-9.\-:*\/]+$/;
  var DRAFT_HOST_SAFE = /^[a-z0-9.\-]+(:\d+)?$/;
  var DRAFT_EXTENSION_ID_SAFE = /^[a-z0-9_-]{1,64}$/i;

  function resolveDraftEnableIds(draft, extensions) {
    if (!draft || !draft.extensionId) {
      return [];
    }
    var list = Array.isArray(extensions) ? extensions : [];
    if (!list.some(function(extension) {
      return extension && extension.id === draft.extensionId;
    })) {
      return [];
    }
    return [draft.extensionId];
  }

  function parseRuleDraft(hash) {
    if (!hash || typeof hash !== "string" || hash.length > DRAFT_HASH_MAX) {
      return null;
    }
    var stripped = hash.charAt(0) === "#" ? hash.slice(1) : hash;
    var queryIndex = stripped.indexOf("?");
    if (queryIndex === -1) {
      return null;
    }
    var tab = stripped.slice(0, queryIndex);
    if (tab !== "rules") {
      return null;
    }
    var params;
    try {
      params = new URLSearchParams(stripped.slice(queryIndex + 1));
    } catch (error) {
      return null;
    }
    if (params.get("error")) {
      return { tab: tab, error: params.get("error") };
    }
    var draftId = params.get("draftId") || "";
    var host = (params.get("host") || "").toLowerCase();
    var pattern = params.get("pattern") || "";
    var suggestWww = params.get("suggestWww") === "1";
    var source = params.get("source") || "";
    if (!draftId || !host || !pattern || source !== "add_active_site") {
      return null;
    }
    if (!DRAFT_HOST_SAFE.test(host)) {
      return null;
    }
    if (!DRAFT_PATTERN_SAFE.test(pattern) || pattern.indexOf("://") === -1) {
      return null;
    }
    var extensionId = params.get("extensionId") || "";
    if (extensionId && !DRAFT_EXTENSION_ID_SAFE.test(extensionId)) {
      return null;
    }
    return {
      draftId: draftId,
      extensionId: extensionId,
      host: host,
      pattern: pattern,
      source: source,
      suggestWww: suggestWww,
      tab: tab
    };
  }

  function AliasEditor(extension) {
    this.alias = ko.observable(extension.alias || "");
    this.id = extension.id;
    this.name = extension.name;
  }

  function historyLabelForEvent(event) {
    var map = {
      close: "Close",
      disabled: "Disabled",
      enabled: "Enabled",
      evaluation: "Evaluation",
      info: "Info",
      timeout: "Timeout"
    };
    return map[event] || (event || "Info");
  }

  function getSyncStatusLabel(status) {
    if (status === "synced" || status === "synced_partial") {
      return status === "synced_partial" ? "Synced (partial)" : "Synced";
    }
    if (status === "error") {
      return "Sync Error";
    }
    return "Not Connected";
  }

  function getSyncStatusBadgeClass(status) {
    if (status === "synced" || status === "synced_partial") {
      return "sync-status-badge sync-status-synced";
    }
    if (status === "error") {
      return "sync-status-badge sync-status-error";
    }
    return "sync-status-badge sync-status-disconnected";
  }

  function formatDateTime(timestamp) {
    if (!timestamp) {
      return "Never";
    }
    return new Date(timestamp).toLocaleString();
  }

  function formatDriveInstallType(status) {
    if (!status || !status.installType) {
      return "Unknown";
    }
    if (status.installType === "development") {
      return "Local / development";
    }
    if (status.installType === "normal") {
      return "Store / normal";
    }
    return "Unknown";
  }

  function formatDriveAuthState(status) {
    if (!status) {
      return "Unknown";
    }
    if (status.driveAuthStatus === "authorized") {
      return "Authorized";
    }
    if (status.driveAuthStatus === "needs_interactive_sign_in") {
      return "Needs sign-in";
    }
    if (status.driveAuthStatus === "error") {
      return "Error";
    }
    return "Unknown";
  }

  function formatDriveAuthProvider(status) {
    if (!status || !status.authProvider) {
      return "Unknown";
    }
    if (status.authProvider === "web_fallback") {
      return "Brave web fallback";
    }
    return "Chrome extension token";
  }

  function formatDriveWebFallback(status) {
    if (!status) {
      return "Unknown";
    }
    if (!status.webFallbackConfigured) {
      return "Not configured";
    }
    if (status.webAuthPreferred) {
      return "Configured and preferred in Brave";
    }
    return "Configured";
  }

  function formatDriveAutoSync(status) {
    if (!status) {
      return "Unknown";
    }
    if (!status.driveSync) {
      return "Disabled";
    }
    return "Enabled every " + (status.intervalMinutes || 60) + " minutes";
  }

  /**
   * Formats the most recent Drive synchronization time.
   * @param {Object} status - Drive synchronization status data.
   * @return {string} The formatted synchronization time, or `"Never"` when no synchronization has occurred.
   */
  function formatDriveLastSync(status) {
    if (!status || !status.lastDriveSync) {
      return "Never";
    }
    return formatDateTime(status.lastDriveSync);
  }

  /**
   * Formats the most recent Drive sync error for display.
   * @param {Object|null|undefined} status - Drive sync status data.
   * @returns {string} The error message, or `"None"` when no error is recorded.
   */
  function formatDriveLastError(status) {
    if (!status || !status.lastDriveSyncError) {
      return "None";
    }
    if (typeof status.lastDriveSyncError === "string") {
      return status.lastDriveSyncError;
    }
    if (status.lastDriveSyncError.message) {
      return status.lastDriveSyncError.message;
    }
    return "Drive sync error";
  }

  /**
   * Builds display-ready rows summarizing Google Drive synchronization status, including remote file, local payload, recovery, and backup details.
   * @param {Object|null|undefined} status - Drive synchronization status data.
   * @return {Array<Object>} Rows containing labels and formatted status values.
   */
  function buildDriveStatusRows(status) {
    var normalized = status || {};
    return [
      { label: "Configured", value: normalized.configured ? "Yes" : "No" },
      { label: "Auth state", value: formatDriveAuthState(normalized) },
      { label: "Auth path", value: formatDriveAuthProvider(normalized) },
      { label: "Extension ID", value: normalized.extensionId || "Unavailable" },
      { label: "Install type", value: formatDriveInstallType(normalized) },
      { label: "Web fallback", value: formatDriveWebFallback(normalized) },
      { label: "Auto-sync", value: formatDriveAutoSync(normalized) },
      { label: "Last sync", value: formatDriveLastSync(normalized) },
      { label: "App-data file ID", value: normalized.fileId || "Not assigned yet" },
      { label: "Drive file size", value: normalized.remote && normalized.remote.size ? normalized.remote.size + " bytes" : "Unknown" },
      { label: "Drive modified", value: normalized.remote && normalized.remote.modifiedTime || "Unknown" },
      { label: "Drive version", value: normalized.remote && normalized.remote.version || "Unknown" },
      { label: "Local payload", value: normalized.local && normalized.local.bytes ? normalized.local.bytes + " bytes" : "Unknown" },
      { label: "Recovery journal", value: normalized.transaction ? normalized.transaction.phase || "Pending" : "Clear" },
      { label: "Undo backup", value: normalized.backupAvailable ? "Available" : "Unavailable" },
      { label: "Last error", value: formatDriveLastError(normalized) },
      {
        label: "Drive storage",
        value: "The sync file lives in the hidden appDataFolder, so there is no browsable folder URL."
      }
    ];
  }

  /**
   * Builds a user-facing headline describing the current Google Drive sync state.
   * @param {Object|null|undefined} status - Drive sync status information.
   * @return {string} A headline describing the sync configuration, authorization, or readiness state.
   */
  function buildDriveStatusHeadline(status) {
    if (!status) {
      return "Google Drive sync status unavailable.";
    }
    if (!status.configured) {
      return "Drive sync is not configured for this build.";
    }
    if (status.driveAuthStatus === "needs_interactive_sign_in") {
      return "Drive sync needs sign-in. Run Sync Drive once to authorize background auto-sync.";
    }
    if (status.driveAuthStatus === "error") {
      return "Drive sync reported an error. Check the last error below.";
    }
    if (!status.driveSync) {
      return "Drive sync is configured but disabled.";
    }
    return "Drive sync is ready.";
  }

  /**
   * Describes the active Google Drive authentication path and fallback configuration.
   * @param {Object|null|undefined} status - Drive authentication status information.
   * @return {string} A human-readable description of the authentication path.
   */
  function buildDriveStatusDetails(status) {
    if (!status) {
      return "Google Drive status is unavailable.";
    }
    if (status.webAuthPreferred) {
      return "Brave is using the Web OAuth fallback path.";
    }
    if (status.webFallbackConfigured) {
      return "Web OAuth fallback is configured for Brave if the Chrome extension flow fails.";
    }
    return "Chrome extension OAuth is active. Brave fallback is not configured.";
  }

  var LOG_LEVEL_BADGE_CLASS = {
    debug: "event-badge event-meta",
    error: "event-badge event-state_changed_off",
    info: "event-badge event-state_changed_on",
    warn: "event-badge event-scheduled"
  };

  /**
   * Builds one display row from a stored diagnostic log entry.
   * Log and Activity rows share the fields the row template reads: badge, title, source, time, details.
   * @param {Object} entry - Entry written by ExtensityLogger.
   * @return {Object} Row for the Activity & Log timeline.
   */
  function buildLogRow(entry) {
    var rawTs = entry.timestamp || "";
    var parsedTs = rawTs ? new Date(rawTs).getTime() : Date.now();
    var epochTs = isFinite(parsedTs) ? parsedTs : Date.now();
    return {
      badgeClass: LOG_LEVEL_BADGE_CLASS[entry.level] || "event-badge",
      badgeText: String(entry.level || "").toUpperCase(),
      details: entry.data ? JSON.stringify(entry.data) : "",
      epochTs: epochTs,
      formattedDate: new Date(epochTs).toLocaleString(),
      isHistoryEntry: false,
      isLogEntry: true,
      level: entry.level,
      ruleId: null,
      ruleLinkText: "",
      source: "log",
      title: String(entry.message || "")
    };
  }

  /**
   * Summarizes a Drive sync audit payload as the categories that changed.
   * @param {string} debugText - The audit payload as stored on the history record (JSON text).
   * @return {string} For example `profiles: 2 added; urlRules: 1 deleted`, `no changes`, or the stored text when it is not JSON.
   */
  function summarizeDriveDebug(debugText) {
    if (!debugText) {
      return "";
    }
    var parsed;
    try {
      parsed = JSON.parse(debugText);
    } catch (error) {
      if (error && error.name === "SyntaxError") {
        return debugText;
      }
      throw error;
    }
    if (!parsed || typeof parsed !== "object") {
      return debugText;
    }
    var parts = [];
    if (Array.isArray(parsed.conflicts) && parsed.conflicts.length) {
      parts.push(parsed.conflicts.length + (parsed.conflicts.length === 1 ? " conflict" : " conflicts"));
    }
    if (parsed.failsafe) {
      parts.push("failsafe stop" + (parsed.failsafe.categoryId ? ": " + parsed.failsafe.categoryId : ""));
    }
    (Array.isArray(parsed.changes) ? parsed.changes : []).forEach(function(change) {
      var counts = ["added", "changed", "deleted"].filter(function(key) {
        return change[key] > 0;
      }).map(function(key) {
        return change[key] + " " + key;
      });
      if (counts.length) {
        parts.push(change.categoryId + ": " + counts.join(", "));
      }
    });
    return parts.length ? parts.join("; ") : "no changes";
  }

  /**
   * Builds the detail line of an Activity row.
   * @param {Object} record - Stored event history record.
   * @return {string} Detail fields joined with bullets.
   */
  function buildHistoryDetails(record) {
    if (record.action === "drive_sync") {
      var summary = summarizeDriveDebug(record.debug);
      var direction = record.result || "sync";
      return summary ? direction + ": " + summary : direction;
    }
    var details = [];
    if (record.action) { details.push("action=" + record.action); }
    if (record.ruleName && !record.ruleId) { details.push("rule=" + record.ruleName); }
    if (record.result) { details.push("result=" + record.result); }
    if (record.url) { details.push("url=" + record.url); }
    if (record.tabId != null) { details.push("tab=" + record.tabId); }
    if (typeof record.previousEnabled === "boolean" && typeof record.nextEnabled === "boolean") {
      details.push("state=" + (record.previousEnabled ? "on" : "off") + "→" + (record.nextEnabled ? "on" : "off"));
    }
    if (record.debug) { details.push("debug=" + record.debug); }
    return details.join(" • ");
  }

  /**
   * Builds one display row from a stored event history record.
   * @param {Object} record - Record from `localState.eventHistory`.
   * @return {Object} Row for the Activity & Log timeline.
   */
  function buildHistoryRow(record) {
    var isDriveSync = record.action === "drive_sync";
    var title = record.extensionName || record.label || "Rule event";
    return {
      badgeClass: "event-badge event-" + (record.result || record.event || "unknown"),
      badgeText: historyLabelForEvent(record.event),
      details: buildHistoryDetails(record),
      formattedDate: new Date(record.timestamp).toLocaleString(),
      id: record.id,
      isError: record.event === "error",
      result: record.result || "",
      ruleId: record.ruleId || null,
      ruleLinkText: record.ruleId ? "rule: " + (record.ruleName || "open") : "",
      source: record.triggeredBy,
      timestamp: record.timestamp,
      title: isDriveSync ? "Drive sync: " + (record.label || "sync") : title,
      triggeredBy: record.triggeredBy
    };
  }

  /**
   * Decides whether a level picked on this page must be saved.
   * A level that arrived from storage is already the logger's level; saving it again would echo
   * the change back to other pages, and two quick changes would then bounce between pages forever.
   * @param {string} pickedLevel - The level now shown in the dropdown.
   * @param {string} loggerLevel - The logger's current level.
   * @return {boolean} True when the level is a new choice made on this page.
   */
  function shouldSaveLogLevel(pickedLevel, loggerLevel) {
    return pickedLevel !== loggerLevel;
  }

  /**
   * Builds the full list of log rows from the stored log, newest first.
   * The stored list is the source of truth, so a rotated log (same length, new tail) still shows its newest entry.
   * @param {Array<Object>|undefined} entries - Stored log entries, oldest first. Missing means the log was cleared.
   * @return {Array<Object>} Log rows, newest first.
   */
  function buildLogRows(entries) {
    if (!Array.isArray(entries)) {
      return [];
    }
    return entries.map(buildLogRow).reverse();
  }

  var KNOWN_HISTORY_SOURCES = ["manual", "profile", "rule", "bulk", "undo", "import"];
  var TIMELINE_PAGE_SIZE = 100;

  /**
   * Builds the Source dropdown: the fixed sources first, then any other source found in the data
   * (Drive sync rows carry `periodic`, `recovery`, and other triggers).
   * @param {Array<Object>} rows - Activity rows.
   * @return {Array<{value: string, label: string}>} Dropdown options.
   */
  function buildSourceOptions(rows) {
    var extras = [];
    rows.forEach(function(row) {
      var source = row.triggeredBy;
      if (source && KNOWN_HISTORY_SOURCES.indexOf(source) === -1 && extras.indexOf(source) === -1) {
        extras.push(source);
      }
    });
    extras.sort();
    return [{ label: "all", value: "all" }, { label: "Off", value: "off" }].concat(
      KNOWN_HISTORY_SOURCES.concat(extras).map(function(source) {
        return { label: source, value: source };
      })
    );
  }

  /**
   * Describes how many timeline rows are rendered.
   * @param {number} total - Rows that match the filters.
   * @param {number} limit - Rows to render.
   * @return {{hasMore: boolean, shown: number, text: string}} Paging state; `text` is empty when every row is shown.
   */
  function buildPagingSummary(total, limit) {
    var shown = Math.min(total, limit);
    var hasMore = total > limit;
    return {
      hasMore: hasMore,
      shown: shown,
      text: hasMore ? "Showing " + shown + " of " + total : ""
    };
  }

  /**
   * Applies the Source and Result view filters to Activity rows.
   * `off` in either filter hides every Activity row; recording is not affected.
   * @param {Array<Object>} rows - Activity rows.
   * @param {string} sourceFilter - `all`, `off`, or a `triggeredBy` value.
   * @param {string} resultFilter - `all`, `off`, or a `result` value.
   * @return {Array<Object>} The rows that pass both filters.
   */
  function filterHistoryRows(rows, sourceFilter, resultFilter) {
    if (sourceFilter === "off" || resultFilter === "off") {
      return [];
    }
    return rows.filter(function(row) {
      if (sourceFilter !== "all" && row.triggeredBy !== sourceFilter) {
        return false;
      }
      if (resultFilter !== "all" && row.result !== resultFilter) {
        return false;
      }
      return true;
    });
  }

  /**
   * Merges Activity and Log rows into one list, newest first.
   * @param {Array<Object>} historyRows - Filtered Activity rows.
   * @param {Array<Object>} logRows - Log rows.
   * @param {boolean} errorsOnly - Keep only Log errors and Activity errors.
   * @return {Array<Object>} Timeline rows.
   */
  function buildTimeline(historyRows, logRows, errorsOnly) {
    var historyItems = historyRows.map(function(row) {
      return Object.assign({}, row, {
        epochTs: row.timestamp,
        isHistoryEntry: true,
        isLogEntry: false
      });
    });
    var all = historyItems.concat(logRows);
    if (errorsOnly) {
      all = all.filter(function(row) {
        return row.isLogEntry ? row.level === "error" : row.isError === true;
      });
    }
    return all.sort(function(left, right) { return right.epochTs - left.epochTs; });
  }

  /**
   * Explains why the timeline is empty.
   * @param {boolean} recordingEnabled - Whether Activity & Log recording is on.
   * @param {boolean} hasAnyRows - Whether any Activity or Log rows exist before filtering.
   * @return {string} The empty-state message.
   */
  function buildTimelineEmptyMessage(recordingEnabled, hasAnyRows) {
    if (!recordingEnabled) {
      return "Recording is off. Turn it on to save new activity and log entries.";
    }
    if (hasAnyRows) {
      return "No entries match the filters.";
    }
    return "Nothing recorded yet.";
  }

  /**
   * Formats timeline rows as plain text for the clipboard, oldest first.
   * @param {Array<Object>} rows - Activity and log rows as shown on the page.
   * @return {string} One line per row, or an empty string for no rows.
   */
  function buildTimelineText(rows) {
    return rows.slice().sort(function(left, right) {
      return left.epochTs - right.epochTs;
    }).map(function(row) {
      return [row.formattedDate, row.badgeText, row.title, row.source, row.details].filter(Boolean).join(" | ");
    }).join("\n");
  }

  /**
   * Create the dashboard's Knockout view model and initialize its state, actions, computed values, and synchronization controls.
   */
  function DashboardViewModel() {
    var self = this;
    self.loading = ko.observable(true);
    self.busy = ko.observable(false);
    self.error = ko.observable("");
    self.message = ko.observable("");
    self.activeTab = ko.observable("history");
    self.historyTab = ko.pureComputed(function() { return self.activeTab() === "history"; });
    self.groupsTab = ko.pureComputed(function() { return self.activeTab() === "groups"; });
    self.rulesTab = ko.pureComputed(function() { return self.activeTab() === "rules"; });
    self.aliasesTab = ko.pureComputed(function() { return self.activeTab() === "aliases"; });
    self.dataTab = ko.pureComputed(function() { return self.activeTab() === "data"; });
    self.syncStatusTab = ko.pureComputed(function() { return self.activeTab() === "sync_status"; });
    self.aboutTab = ko.pureComputed(function() { return self.activeTab() === "about"; });
    self.showTabHistory = function() { self.activeTab("history"); };
    self.showTabGroups = function() { self.activeTab("groups"); };
    self.showTabRules = function() { self.activeTab("rules"); };
    self.showTabAliases = function() { self.activeTab("aliases"); };
    self.showTabData = function() { self.activeTab("data"); };
    self.showTabSyncStatus = function() {
      self.activeTab("sync_status");
      self.refreshDriveSyncStatus();
    };
    self.showTabAbout = function() { self.activeTab("about"); };
    self.appVersion = ko.observable("");
    self.needsWebStorePermission = ko.observable(false);

    self.checkWebStorePermission = function() {
      chrome.permissions.contains(
        { origins: ["https://chromewebstore.google.com/*"] },
        function(granted) { self.needsWebStorePermission(!granted); }
      );
    };

    self.requestWebStorePermission = function() {
      chrome.permissions.request(
        { origins: ["https://chromewebstore.google.com/*"] },
        function(granted) { self.needsWebStorePermission(!granted); }
      );
    };

    self.options = new OptionsCollection();
    self.extensions = ko.observableArray([]);
    self.aliasRows = ko.observableArray([]);
    self.groups = ko.observableArray([]);
    self.rules = ko.observableArray([]);
    self.historyRows = ko.observableArray([]);
    self.historySourceFilter = ko.observable("all");
    self.historyResultFilter = ko.observable("all");
    self.ruleTesterUrl = ko.observable("");
    self.ruleTestResult = ko.observable(null);
    self.selectedRuleId = ko.observable("");
    self.syncStatus = ko.observable("not_connected");
    self.syncStatusReason = ko.observable("Run a check to verify extension data in chrome.storage.sync.");
    self.syncStatusDetails = ko.observable("");
    self.syncStatusTimestamp = ko.observable(null);
    self.syncStatusLabel = ko.pureComputed(function() {
      return getSyncStatusLabel(self.syncStatus());
    });
    self.syncStatusBadgeClass = ko.pureComputed(function() {
      return getSyncStatusBadgeClass(self.syncStatus());
    });
    self.syncStatusCheckedAt = ko.pureComputed(function() {
      if (!self.syncStatusTimestamp()) {
        return "";
      }
      return "Last checked: " + new Date(self.syncStatusTimestamp()).toLocaleString();
    });
    self.driveStatus = ko.observable(null);
    self.driveStatusTimestamp = ko.observable(null);
    self.driveStatusHeadline = ko.pureComputed(function() {
      return buildDriveStatusHeadline(self.driveStatus());
    });
    self.driveStatusDetails = ko.pureComputed(function() {
      return buildDriveStatusDetails(self.driveStatus());
    });
    self.driveStatusCheckedAt = ko.pureComputed(function() {
      if (!self.driveStatusTimestamp()) {
        return "";
      }
      return "Last checked: " + new Date(self.driveStatusTimestamp()).toLocaleString();
    });
    self.driveStatusRows = ko.pureComputed(function() {
      return buildDriveStatusRows(self.driveStatus());
    });
    self.driveWebClientIdInput = ko.observable("");
    self.driveOAuthClientLabel = ko.pureComputed(function() {
      var s = self.driveStatus();
      return (s && s.configured) ? "Configured (manifest)" : "Not configured";
    });
    self.driveOAuthExtensionId = ko.pureComputed(function() {
      var s = self.driveStatus();
      return (s && s.extensionId) ? s.extensionId : "Unknown";
    });
    self.driveOAuthInstallType = ko.pureComputed(function() {
      var s = self.driveStatus();
      return (s && s.installType) ? s.installType : "Unknown";
    });
    self.driveOAuthAuthPath = ko.pureComputed(function() {
      var s = self.driveStatus();
      return (s && s.webAuthPreferred) ? "Brave web fallback" : "Chrome extension token";
    });
    self.driveOAuthRedirectUri = ko.pureComputed(function() {
      var s = self.driveStatus();
      return (s && s.extensionId) ? "https://" + s.extensionId + ".chromiumapp.org/drive" : "";
    });

    self.historySourceOptions = ko.pureComputed(function() {
      return buildSourceOptions(self.historyRows());
    });

    self.filteredHistoryRows = ko.pureComputed(function() {
      return filterHistoryRows(self.historyRows(), self.historySourceFilter(), self.historyResultFilter());
    });

    self.ruleTestSummary = ko.pureComputed(function() {
      var result = self.ruleTestResult();
      if (!result) {
        return "";
      }
      if (result.result === "unsupported_url") {
        return "Only http and https URLs can be tested.";
      }
      if (result.result === "no_match") {
        return "No URL rules matched this URL.";
      }
      if (result.result === "no_op") {
        return "Rules matched, but the final state matches the current extension states.";
      }
      return "Rules matched and would change extension state.";
    });

    self.ruleResultBadgeClass = function(result) {
      return "event-badge event-" + (result || "info");
    };

    self.openRelatedRule = function(row) {
      if (!row || !row.ruleId) {
        return;
      }
      self.selectedRuleId(row.ruleId);
      self.activeTab("rules");
    };

    self.clearRuleSelection = function() {
      self.selectedRuleId("");
    };

    self.testRules = function() {
      var url = String(self.ruleTesterUrl() || "").trim();
      if (!url) {
        self.ruleTestResult(null);
        self.error("Enter a URL to test.");
        return;
      }
      self.performAction(ExtensityApi.testUrlRules(url)).then(function(payload) {
        var matchedRules = (payload.matchedRules || []).map(function(rule) {
          return Object.assign({}, rule, {
            affectedCount: (rule.enableIds || []).length + (rule.disableIds || []).length,
            badgeClass: "event-badge event-info",
            isSelected: rule.id === self.selectedRuleId()
          });
        });
        var finalChanges = (payload.finalChanges || []).map(function(change) {
          var chain = payload.perExtension && payload.perExtension[change.extensionId] ? payload.perExtension[change.extensionId] : [];
          var overrides = chain.slice(0, -1).map(function(entry) {
            return (entry.ruleName || entry.ruleId || "Rule") + " → " + (entry.enabled ? "enable" : "disable");
          });
          return Object.assign({}, change, {
            actionLabel: change.enabled ? "Enable" : "Disable",
            badgeClass: self.ruleResultBadgeClass(change.enabled ? "state_changed_on" : "state_changed_off"),
            overrideLine: overrides.join(" • "),
            overrides: overrides,
            stateLabel: (change.previousEnabled ? "On" : "Off") + " → " + (change.enabled ? "On" : "Off")
          });
        });
        self.ruleTestResult({
          finalChanges: finalChanges,
          matchedRules: matchedRules,
          result: payload.result,
          url: payload.url
        });
      }).catch(function() {});
    };

    self.applyHistory = function(eventHistory) {
      self.historyRows(eventHistory.slice().reverse().map(buildHistoryRow));
    };

    self.applyState = function(state) {
      var localState = state && state.localState ? state.localState : {};
      var extensionList = Array.isArray(state && state.extensions) ? state.extensions : [];
      var groupOrder = Array.isArray(localState.groupOrder) ? localState.groupOrder : [];
      var groups = localState.groups || {};
      var urlRules = Array.isArray(localState.urlRules) ? localState.urlRules : [];
      var eventHistory = Array.isArray(localState.eventHistory) ? localState.eventHistory : [];
      self.appVersion((state.metadata && state.metadata.version) || "");
      self.options.apply(state.options);
      ExtensityUtils.applyThemeClasses(state.options);
      applyCssVars(state.options);
      self.extensions(extensionList.filter(function(extension) {
        return !extension.isApp;
      }));
      self.aliasRows(self.extensions().map(function(extension) {
        return new AliasEditor(extension);
      }));
      self.groups(groupOrder.filter(function(groupId) {
        return Object.prototype.hasOwnProperty.call(groups, groupId);
      }).map(function(groupId) {
        return new GroupEditor(groups[groupId]);
      }));
      var ruleEditors = urlRules.map(function(rule) {
        var editor = new RuleEditor(rule, self.extensions());
        editor.isSelected(editor.id() === self.selectedRuleId());
        return editor;
      });
      self.rules(ruleEditors);
      self.refreshPeerRules();
      self.applyHistory(eventHistory);
      if (self.ruleTestResult()) {
        self.ruleTestResult(null);
      }
      self.applyPendingDraft();
      if (window.ExtensityTooltips && window.ExtensityTooltips.applyAutoTooltips) {
        window.ExtensityTooltips.applyAutoTooltips(document.body);
      }
      self.loading(false);
      self.error("");
      self.checkWebStorePermission();
    };

    self.pendingDraft = null;

    self.applyPendingDraft = function() {
      var draft = self.pendingDraft;
      if (!draft) {
        return;
      }
      self.pendingDraft = null;
      try {
        if (window.history && typeof window.history.replaceState === "function") {
          window.history.replaceState(null, "", window.location.pathname + window.location.search);
        }
      } catch (error) {
        // ignore — replaceState is best-effort
      }
      self.activeTab("rules");
      if (draft.error) {
        self.error("Cannot add a URL rule for this site. URL rules only support http and https.");
        return;
      }
      var editor = new RuleEditor({
        active: true,
        draftHost: draft.host,
        draftWww: draft.suggestWww,
        enableIds: resolveDraftEnableIds(draft, self.extensions()),
        disableIds: [],
        id: draft.draftId,
        isDraft: true,
        matchMethod: "wildcard",
        name: draft.host,
        urlPattern: draft.pattern
      }, self.extensions());
      editor.showEnable(true);
      editor.isSelected(true);
      self.rules.unshift(editor);
      self.refreshPeerRules();
      self.selectedRuleId(draft.draftId);
      self.message("Draft for " + draft.host + " — review extensions and click Save URL rules.");
    };

    self.performAction = function(request) {
      self.busy(true);
      self.error("");

      return request.then(function(payload) {
        if (payload.state) {
          self.applyState(payload.state);
        }
        return payload;
      }).catch(function(error) {
        if (error.state) {
          self.applyState(error.state);
        }
        self.error(error.message);
        throw error;
      }).finally(function() {
        self.busy(false);
      });
    };

    self.refresh = function() {
      self.loading(true);
      return self.performAction(ExtensityApi.getState()).then(function(payload) {
        return self.refreshDriveSyncStatus().then(function() {
          return payload;
        });
      });
    };

    self.refreshDriveSyncStatus = function() {
      if (typeof ExtensityApi === "undefined" || typeof ExtensityApi.getDriveSyncStatus !== "function") {
        self.driveStatus(null);
        self.driveStatusTimestamp(Date.now());
        return Promise.resolve(null);
      }
      return ExtensityApi.getDriveSyncStatus().then(function(payload) {
        self.driveStatusTimestamp(Date.now());
        var status = payload && payload.status ? payload.status : null;
        self.driveStatus(status);
        if (status && status.webClientId && !self.driveWebClientIdInput()) {
          self.driveWebClientIdInput(status.webClientId);
        }
        return payload;
      }).catch(function() {
        self.driveStatusTimestamp(Date.now());
        self.driveStatus(null);
        return null;
      });
    };

    self.isTab = function(tab) {
      return self.activeTab() === tab;
    };

    self.eventBadgeClass = function(event) {
      return "event-badge event-" + (event || "unknown");
    };

    self.saveAliases = function() {
      var aliases = self.aliasRows().reduce(function(result, row) {
        if ((row.alias() || "").trim()) {
          result[row.id] = row.alias().trim();
        }
        return result;
      }, {});

      self.performAction(ExtensityApi.saveAliases(aliases)).then(function() {
        self.message("Aliases saved.");
      }).catch(function() {});
    };

    self.addGroup = function() {
      self.groups.push(new GroupEditor({}));
    };

    self.removeGroup = function(group) {
      self.groups.remove(group);
    };

    self.saveGroups = function() {
      var groups = {};
      var order = self.groups().map(function(group) {
        var data = group.toJS();
        groups[data.id] = data;
        return data.id;
      });

      self.performAction(ExtensityApi.saveGroups(groups, order)).then(function() {
        self.message("Groups saved.");
      }).catch(function() {});
    };

    self.refreshPeerRules = function() {
      var current = self.rules();
      current.forEach(function(rule) {
        rule.peerRules(current);
      });
    };

    self.addRule = function() {
      self.rules.push(new RuleEditor({}, self.extensions()));
      self.refreshPeerRules();
    };

    self.removeRule = function(rule) {
      self.rules.remove(rule);
      self.refreshPeerRules();
    };

    self.saveRules = function() {
      var rules = [];
      self.rules().forEach(function(rule) {
        var raw = rule.toJS();
        rules.push(raw);
        if (rule.isDraft() && rule.draftWww() && rule.draftHost()) {
          var host = rule.draftHost();
          var siblingPattern = "*://www." + host + "/*";
          var siblingExists = rules.some(function(existing) {
            return existing.urlPattern === siblingPattern;
          });
          if (!siblingExists) {
            rules.push({
              active: raw.active,
              disableIds: raw.disableIds.slice(),
              enableIds: raw.enableIds.slice(),
              id: ExtensityStorage.makeId("rule"),
              matchMethod: raw.matchMethod,
              name: (raw.name || host) + " (www)",
              urlPattern: siblingPattern
            });
          }
        }
      });

      self.performAction(ExtensityApi.saveUrlRules(rules)).then(function() {
        self.message("URL rules saved.");
      }).catch(function() {});
    };

    function downloadBackup(payload, filenamePrefix) {
      ExtensityIO.downloadText(
        ExtensityIO.exportFilename(filenamePrefix, "json"),
        JSON.stringify(payload.envelope, null, 2),
        "application/json;charset=utf-8"
      );
    }

    self.exportJson = function() {
      self.performAction(ExtensityApi.exportBackup()).then(function(payload) {
        downloadBackup(payload, "extensity-plus-backup");
      }).catch(function() {});
    };

    self.exportProfilesJson = function() {
      self.performAction(ExtensityApi.exportBackup("profiles")).then(function(payload) {
        downloadBackup(payload, "extensity-plus-profiles");
      }).catch(function() {});
    };

    self.exportSettingsJson = function() {
      self.performAction(ExtensityApi.exportBackup("settings")).then(function(payload) {
        downloadBackup(payload, "extensity-plus-settings");
      }).catch(function() {});
    };

    self.exportProfilesSettingsJson = function() {
      self.performAction(ExtensityApi.exportBackup("profiles_settings")).then(function(payload) {
        downloadBackup(payload, "extensity-plus-profiles-settings");
      }).catch(function() {});
    };

    self.exportUrlRulesJson = function() {
      self.performAction(ExtensityApi.exportBackup("url_rules")).then(function(payload) {
        downloadBackup(payload, "extensity-plus-url-rules");
      }).catch(function() {});
    };

    self.exportCsv = function() {
      self.performAction(ExtensityApi.getState()).then(function(payload) {
        var csv = ExtensityImportExport.buildExtensionsCsv(payload.state.extensions);
        ExtensityIO.downloadText(ExtensityIO.exportFilename("extensity-extensions", "csv"), csv, "text/csv;charset=utf-8");
      }).catch(function() {});
    };

    self.importJson = function(viewModel, event) {
      var file = event.target.files && event.target.files[0];
      if (!file) {
        return;
      }

      self.busy(true);
      ExtensityIO.readFileAsText(file).then(function(content) {
        return JSON.parse(content);
      }).then(function(envelope) {
        return ExtensityApi.importBackup(envelope);
      }).then(function(payload) {
        self.applyState(payload.state);
        self.message(ExtensityUtils.importSuccessMessage(payload.importScope));
      }).catch(function(error) {
        if (error.state) {
          self.applyState(error.state);
        }
        self.error(error.message);
      }).finally(function() {
        self.busy(false);
        event.target.value = "";
      });
    };

    self.formatHistoryDate = function(timestamp) {
      return new Date(timestamp).toLocaleString();
    };

    self.driveConflictVisible = ko.pureComputed(function() {
      return !!self.options.drivePendingConflict();
    });
    self.driveConflictSummary = ko.pureComputed(function() {
      var conflict = self.options.drivePendingConflict();
      if (!conflict) {
        return "";
      }
      try {
        return ExtensityDriveSync.describeDrivePendingConflict(conflict);
      } catch (err) {
        return "Drive sync conflict" + (conflict.reason ? " (" + conflict.reason + ")" : "") +
          ". Click Cancel or check for an extension update.";
      }
    });
    self.driveConflictResolvable = ko.pureComputed(function() {
      return ExtensityDriveSync.isDriveConflictResolvable(self.options.drivePendingConflict());
    });
    self.driveConflictDuplicateFiles = ko.pureComputed(function() {
      var conflict = self.options.drivePendingConflict();
      if (!conflict || conflict.reason !== "duplicate_remote_files" || !Array.isArray(conflict.duplicateFiles)) {
        return [];
      }
      return conflict.duplicateFiles.map(function(file) {
        return {
          id: file.id,
          modifiedLabel: file.modifiedTime ? new Date(file.modifiedTime).toLocaleString() : "Unknown modified time",
          name: file.name || "extensity-plus-sync.json",
          sizeLabel: file.size ? (file.size + " bytes") : "Unknown size"
        };
      });
    });
    self.driveConflictHasDuplicates = ko.pureComputed(function() {
      return self.driveConflictDuplicateFiles().length > 0;
    });
    self.driveDeleteDuplicateFile = function(file) {
      if (!file || !file.id) {
        return Promise.resolve();
      }
      self.error("");
      return self.performAction(ExtensityApi.deleteDriveFile(file.id)).then(function() {
        self.message("Deleted duplicate Drive sync file.");
        return self.refreshDriveSyncStatus();
      }).catch(function(err) {
        self.error((err && err.message) || "Failed to delete the Drive sync file.");
      });
    };
    self.driveSyncStatusLabel = ko.pureComputed(function() {
      var authStatus = typeof self.options.driveAuthStatus === "function"
        ? self.options.driveAuthStatus()
        : "unknown";
      var driveError = self.options.lastDriveSyncError();
      var at = self.options.lastDriveSync();
      if (authStatus === "needs_interactive_sign_in") {
        return "Google Drive sync needs sign-in. Run Sync Drive once to authorize background auto-sync.";
      }
      if (driveError && driveError.message) {
        return "Google Drive error: " + driveError.message;
      }
      if (!at) {
        return "Google Drive: not synced yet. Configure OAuth client id and run Sync Drive.";
      }
      return "Google Drive last sync: " + new Date(at).toLocaleString();
    });

    function handleDriveSyncResult(payload) {
      var result = payload && payload.result ? payload.result : {};
      if (result.status === "conflict" || result.status === "failsafe") {
        self.message(result.message || "Drive sync needs your input.");
        self.refreshDriveSyncStatus();
        return;
      }
      if (result.status === "cancelled") {
        self.message("Drive sync cancelled.");
        self.refreshDriveSyncStatus();
        return;
      }
      self.message("Drive sync completed (" + (result.status || "ok") + ").");
      self.refreshDriveSyncStatus();
    }

    function handleDriveSyncError(err) {
      var message = (err && err.message) || "Drive sync failed.";
      // refresh() clears self.error through performAction, so the message is set after it settles.
      return self.refresh().catch(function() {}).then(function() {
        self.error(message);
      });
    }

    self.driveSyncNow = function() {
      return self.performAction(ExtensityApi.syncDrive({ direction: "sync" })).then(handleDriveSyncResult).catch(handleDriveSyncError);
    };

    self.drivePush = function() {
      return self.performAction(ExtensityApi.syncDrive({ direction: "push" })).then(handleDriveSyncResult).catch(handleDriveSyncError);
    };

    self.drivePull = function() {
      return self.performAction(ExtensityApi.syncDrive({ direction: "pull" })).then(handleDriveSyncResult).catch(handleDriveSyncError);
    };

    self.driveResolveKeepLocal = function() {
      return self.performAction(ExtensityApi.resolveDriveConflict("keep_local")).then(handleDriveSyncResult).catch(handleDriveSyncError);
    };

    self.driveResolveKeepRemote = function() {
      return self.performAction(ExtensityApi.resolveDriveConflict("keep_remote")).then(handleDriveSyncResult).catch(handleDriveSyncError);
    };

    self.driveResolveCancel = function() {
      return self.performAction(ExtensityApi.resolveDriveConflict("cancel")).then(handleDriveSyncResult).catch(handleDriveSyncError);
    };

    self.saveDriveSettings = function() {
      self.performAction(ExtensityApi.saveOptions(self.options.pickChanged(self.options.toJS()))).then(function(payload) {
        if (payload && payload.state) {
          self.applyState(payload.state);
        }
        self.message("Drive sync settings saved.");
        self.refreshDriveSyncStatus();
      }).catch(function() {});
    };

    self.restoreDriveBackup = function() {
      self.performAction(ExtensityApi.restoreDriveSyncBackup()).then(function(payload) {
        if (payload && payload.state) {
          self.applyState(payload.state);
        }
        self.message("Latest Drive sync backup restored.");
        self.refreshDriveSyncStatus();
      }).catch(function() {});
    };

    self.openGoogleDrive = function() {
      if (typeof window !== "undefined" && typeof window.open === "function") {
        window.open("https://drive.google.com/drive/u/0", "_blank", "noopener,noreferrer");
      }
    };

    self.checkSyncStatus = function() {
      self.busy(true);
      self.error("");
      self.message("");

      ExtensityBrowserSync.checkBrowserSyncHealth(self.options.keys || []).then(function(result) {
        self.syncStatus(result.status);
        self.syncStatusReason(result.reason);
        self.syncStatusDetails(result.detailsSummary || "");
        self.syncStatusTimestamp(Date.now());
        self.busy(false);
      });
    };

    var _logger = typeof window !== "undefined" && window.ExtensityLogger ? window.ExtensityLogger : null;
    var LOG_ACTION_STATUS_MS = 3000;
    var _logActionStatusTimer = null;

    var _debugOrigConsoleError = null;
    var _debugOrigConsoleWarn = null;
    var _debugOrigOnerror = null;

    function installDebugHooks() {
      if (_debugOrigConsoleError !== null) { return; }
      _debugOrigConsoleError = console.error;
      _debugOrigConsoleWarn = console.warn;
      console.error = function() {
        _debugOrigConsoleError.apply(console, arguments);
        if (_logger) { _logger.error("[console.error] " + Array.prototype.slice.call(arguments).join(" ")); }
      };
      console.warn = function() {
        _debugOrigConsoleWarn.apply(console, arguments);
        if (_logger) { _logger.warn("[console.warn] " + Array.prototype.slice.call(arguments).join(" ")); }
      };
      _debugOrigOnerror = window.onerror || null;
      window.onerror = function(msg, src, line) {
        if (_logger) { _logger.error("[uncaught] " + msg, { src: src, line: line }); }
        if (typeof _debugOrigOnerror === "function") { return _debugOrigOnerror.apply(window, arguments); }
      };
    }

    function removeDebugHooks() {
      if (_debugOrigConsoleError !== null) {
        console.error = _debugOrigConsoleError;
        _debugOrigConsoleError = null;
      }
      if (_debugOrigConsoleWarn !== null) {
        console.warn = _debugOrigConsoleWarn;
        _debugOrigConsoleWarn = null;
      }
      window.onerror = _debugOrigOnerror;
      _debugOrigOnerror = null;
    }

    self.logEntries = ko.observableArray([]);
    self.logLevel = ko.observable(_logger ? _logger.getLevel() : "warn");
    self.errorsOnly = ko.observable(false);
    self.logEmpty = ko.pureComputed(function() { return self.logEntries().length === 0; });
    self.logActionStatus = ko.observable("");
    self.recordingEnabled = ko.pureComputed(function() {
      return self.options.activityLogEnabled() !== false;
    });
    self.recordingLabel = ko.pureComputed(function() {
      return self.recordingEnabled() ? "On" : "Off";
    });
    self.recordingAriaChecked = ko.pureComputed(function() {
      return self.recordingEnabled() ? "true" : "false";
    });

    self.toggleRecording = function() {
      var next = !self.recordingEnabled();
      self.busy(true);
      self.error("");
      // Only this key is sent, so unsaved Drive fields on this page are not persisted.
      ExtensityApi.saveOptions({ activityLogEnabled: next }).then(function() {
        self.options.activityLogEnabled(next);
      }).catch(function(err) {
        self.error((err && err.message) || "Failed to change Recording.");
      }).finally(function() {
        self.busy(false);
      });
    };

    function showLogActionStatus(text) {
      self.logActionStatus(text);
      if (_logActionStatusTimer !== null) {
        clearTimeout(_logActionStatusTimer);
      }
      _logActionStatusTimer = setTimeout(function() {
        _logActionStatusTimer = null;
        self.logActionStatus("");
      }, LOG_ACTION_STATUS_MS);
    }

    if (_logger) {
      _logger.loadLevel(function(level) {
        self.logLevel(level);
        if (level === "debug") { installDebugHooks(); }
      });
      _logger.readShared(function(entries) {
        self.logEntries(buildLogRows(entries));
      });
    }

    if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.onChanged) {
      chrome.storage.onChanged.addListener(function(changes, area) {
        if (area !== "local") { return; }
        if (changes.extensityLog) {
          self.logEntries(buildLogRows(changes.extensityLog.newValue));
        }
        if (changes.eventHistory) {
          // Rows only: a full applyState would rebuild the editors and drop unsaved edits.
          self.applyHistory(Array.isArray(changes.eventHistory.newValue) ? changes.eventHistory.newValue : []);
        }
        if (changes.logLevel && typeof changes.logLevel.newValue === "string") {
          self.logLevel(changes.logLevel.newValue);
        }
        if (changes.activityLogEnabled && typeof changes.activityLogEnabled.newValue === "boolean") {
          // The service worker mirrors the Recording setting here; keep the switch current
          // so a later save from this page does not write a stale value back.
          self.options.activityLogEnabled(changes.activityLogEnabled.newValue);
        }
      });
    }

    self.logLevel.subscribe(function(val) {
      if (_logger && shouldSaveLogLevel(val, _logger.getLevel())) {
        _logger.setLevel(val);
      }
      if (val === "debug") {
        installDebugHooks();
      } else {
        removeDebugHooks();
      }
    });

    self.clearLog = function() {
      if (!window.confirm("Delete all activity history and the diagnostic log on this device?")) {
        return;
      }
      self.busy(true);
      self.error("");
      // Only the activity rows and the log are refreshed, so unsaved edits in other tabs survive.
      ExtensityApi.clearActivityLog().then(function(payload) {
        var localState = payload && payload.state && payload.state.localState ? payload.state.localState : {};
        self.applyHistory(Array.isArray(localState.eventHistory) ? localState.eventHistory : []);
        if (_logger) {
          _logger.clearEntries();
        }
        self.logEntries([]);
        showLogActionStatus("Cleared");
      }).catch(function(err) {
        self.error((err && err.message) || "Failed to clear Activity & Log.");
      }).finally(function() {
        self.busy(false);
      });
    };

    self.copyLog = function() {
      var rows = self.unifiedTimeline();
      if (!rows.length) {
        showLogActionStatus("Nothing to copy");
        return;
      }
      if (!navigator.clipboard || typeof navigator.clipboard.writeText !== "function") {
        self.error("Clipboard is not available on this page.");
        return;
      }
      navigator.clipboard.writeText(buildTimelineText(rows)).then(function() {
        showLogActionStatus("Copied " + rows.length + (rows.length === 1 ? " entry" : " entries"));
      }).catch(function(err) {
        self.error("Copy failed: " + ((err && err.message) || "clipboard write was rejected."));
      });
    };

    self.unifiedTimeline = ko.computed(function() {
      return buildTimeline(self.filteredHistoryRows(), self.logEntries(), self.errorsOnly());
    });

    self.unifiedEmpty = ko.pureComputed(function() {
      return self.unifiedTimeline().length === 0;
    });

    self.timelineLimit = ko.observable(TIMELINE_PAGE_SIZE);
    self.timelinePaging = ko.pureComputed(function() {
      return buildPagingSummary(self.unifiedTimeline().length, self.timelineLimit());
    });
    self.visibleTimeline = ko.pureComputed(function() {
      return self.unifiedTimeline().slice(0, self.timelineLimit());
    });
    self.timelineHasMore = ko.pureComputed(function() {
      return self.timelinePaging().hasMore;
    });
    self.timelineShowingText = ko.pureComputed(function() {
      return self.timelinePaging().text;
    });
    self.showMoreTimeline = function() {
      self.timelineLimit(self.timelineLimit() + TIMELINE_PAGE_SIZE);
    };

    self.timelineEmptyMessage = ko.pureComputed(function() {
      return buildTimelineEmptyMessage(
        self.recordingEnabled(),
        self.historyRows().length > 0 || self.logEntries().length > 0
      );
    });

    self.driveConnectionReport = ko.observable(null);

    self.driveTestSteps = ko.pureComputed(function() {
      var report = self.driveConnectionReport();
      if (!report || !Array.isArray(report.steps)) {
        return [];
      }
      return report.steps.map(function(s) {
        return {
          name: s.name,
          detail: s.detail || "",
          statusBadge: s.status,
          statusOk: s.status === "ok",
          statusWarn: s.status === "warn" || s.status === "info" || s.status === "skip",
          statusFail: s.status === "fail"
        };
      });
    });

    self.testDriveConnection = function() {
      self.busy(true);
      self.error("");
      self.driveConnectionReport(null);
      ExtensityApi.testDriveConnection().then(function(result) {
        var report = result && result.report ? result.report : null;
        self.driveConnectionReport(report);
        if (_logger && report) {
          if (report.success) {
            _logger.info("Drive connection test passed.");
          } else {
            _logger.warn("Drive connection test failed.");
          }
        }
      }).catch(function(err) {
        self.error((err && err.message) || "Drive connection test failed.");
        if (_logger) {
          _logger.error("Drive connection test error.", { message: err && err.message });
        }
      }).finally(function() {
        self.busy(false);
      });
    };

    self.saveDriveWebClientId = function() {
      var clientId = (self.driveWebClientIdInput() || "").trim();
      self.busy(true);
      self.error("");
      ExtensityApi.setDriveWebClientId(clientId).then(function() {
        self.message("Web OAuth client ID saved. Drive sync will use the new value on next attempt.");
        return self.refreshDriveSyncStatus();
      }).catch(function(err) {
        self.error((err && err.message) || "Failed to save web client ID.");
      }).finally(function() {
        self.busy(false);
      });
    };
  }

  if (typeof window !== "undefined") {
    window.ExtensityDashboardInternals = {
      selectionSummary: selectionSummary,
      buildDriveStatusDetails: buildDriveStatusDetails,
      buildDriveStatusHeadline: buildDriveStatusHeadline,
      buildDriveStatusRows: buildDriveStatusRows,
      buildHistoryRow: buildHistoryRow,
      buildLogRows: buildLogRows,
      buildPagingSummary: buildPagingSummary,
      buildSourceOptions: buildSourceOptions,
      buildTimeline: buildTimeline,
      buildTimelineEmptyMessage: buildTimelineEmptyMessage,
      buildTimelineText: buildTimelineText,
      filterHistoryRows: filterHistoryRows,
      parseRuleDraft: parseRuleDraft,
      resolveDraftEnableIds: resolveDraftEnableIds,
      shouldSaveLogLevel: shouldSaveLogLevel,
      summarizeDriveDebug: summarizeDriveDebug
    };
  }

  _.defer(function() {
    var vm = new DashboardViewModel();
    vm.pendingDraft = parseRuleDraft(window.location.hash);
    ko.bindingProvider.instance = new ko.secureBindingsProvider({});
    ko.applyBindings(vm, document.getElementById("dashboard-page"));
    if (typeof ExtensityBrowserSync !== "undefined" && ExtensityBrowserSync.attachSyncRemoteUpdateListener) {
      ExtensityBrowserSync.attachSyncRemoteUpdateListener(function() {
        vm.refresh();
        vm.refreshDriveSyncStatus();
      });
    }
    vm.refresh();
  });
});
