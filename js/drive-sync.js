(function(root) {
  var DRIVE_FILE_NAME = "extensity-plus-sync.json";
  var ENVELOPE_VERSION = "2.0.0";
  var DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.appdata";
  var PLACEHOLDER_CLIENT_ID = "REPLACE_WITH_OAUTH_CLIENT_ID.apps.googleusercontent.com";
  var PLACEHOLDER_WEB_CLIENT_ID = "REPLACE_WITH_DRIVE_WEB_CLIENT_ID.apps.googleusercontent.com";
  var DRIVE_WEB_AUTH_CACHE_KEY = "driveWebAuthToken";
  var DRIVE_WEB_AUTH_PATH = "drive";
  var DRIVE_WEB_AUTH_EXPIRY_SKEW_MS = 60000;
  var DRIVE_PREVIEW_CONFIRMATION_KEY = "drivePreviewConfirmations";
  var GOOGLE_OAUTH_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
  var CATEGORY_IDS = ["options", "profiles", "aliases", "groups", "urlRules", "history"];
  var DEFAULT_CATEGORY_FLAGS = {
    aliases: true,
    groups: true,
    history: false,
    options: true,
    profiles: true,
    urlRules: true
  };
  var CATEGORY_LABELS = {
    aliases: "Aliases",
    groups: "Groups",
    history: "History",
    options: "Options",
    profiles: "Profiles",
    urlRules: "URL rules"
  };
  var DRIVE_SYNC_OPTION_KEYS = [
    "driveSync",
    "driveAutoSyncIntervalMinutes",
    "driveChangeBasedSync",
    "driveFailsafeEnabled",
    "driveFailsafeThresholdPercent",
    "driveSyncOnStartup",
    "driveSyncStrategy",
    "driveSyncDeletionPolicy",
    "driveTimeBasedSync",
    "driveSyncCategories",
    "lastDriveSync",
    "lastDriveSyncError"
  ];
  // Options that describe *this device* rather than the user's settings. They must never
  // enter the synced payload: every device writes its own value, so leaving them in makes
  // the options category permanently divergent — each sync then writes to Drive, bumps the
  // file version, and invalidates any in-flight preview confirmation.
  // `syncWriterId` is injected into options by background.js loadDriveContext();
  // `driveAuthStatus` is this device's OAuth state.
  var DRIVE_DEVICE_LOCAL_OPTION_KEYS = [
    "driveAuthStatus",
    "syncWriterId"
  ];
  // Options that are not the user's portable settings: `activeProfile` is what this device
  // last applied; `profileMeta` duplicates the Profiles category; `migration` and every
  // `migration_*` key record this install's upgrades; `syncMode`, `localProfiles` and
  // `syncProfilesPartial` describe how this browser uses chrome.storage.sync.
  var DRIVE_NON_SYNCED_OPTION_KEYS = [
    "activeProfile",
    "localProfiles",
    "migration",
    "profileMeta",
    "syncMode",
    "syncProfilesPartial"
  ];
  // How a delete on one device is applied to the others.
  // "additive"  - never remove an item that still exists on the other side (default, safest).
  // "mirror"    - propagate deletions, so both sides converge on the same set.
  var DELETION_POLICY_ADDITIVE = "additive";
  var DELETION_POLICY_MIRROR = "mirror";
  var DELETION_POLICIES = [DELETION_POLICY_ADDITIVE, DELETION_POLICY_MIRROR];
  var DRIVE_MAX_RETRIES = 3;
  var DRIVE_RETRY_BASE_DELAY_MS = 1000;
  var DRIVE_REQUEST_TIMEOUT_MS = 15000;
  var DRIVE_RETRYABLE_HTTP_STATUSES = [429, 500, 502, 503, 504];
  var DRIVE_BACKUP_LIMIT = 3;
  var DRIVE_FAILSAFE_ABSOLUTE_DELETIONS = 1000;
  // The percentage rules apply only once this many items would be deleted or replaced, so
  // renaming one of two aliases is not treated as a destructive change.
  var DRIVE_FAILSAFE_MIN_ITEMS = 5;
  var DRIVE_MAX_CONCURRENCY_RETRIES = 3;
  var activeSyncPromise = null;

  // Mirrors js/history-logger.js maxRecords so merged history truncation matches append truncation.
  var HISTORY_MAX_RECORDS = 500;

  function getStorage() {
    return root.ExtensityStorage || {};
  }

  function isObject(value) {
    return !!value && Object.prototype.toString.call(value) === "[object Object]";
  }

  function clone(value) {
    return JSON.parse(JSON.stringify(value));
  }

  // User-supplied ids can match Object.prototype names such as "constructor".
  function createMap() {
    return Object.create(null);
  }

  function hasOwn(map, key) {
    return !!map && Object.prototype.hasOwnProperty.call(map, key);
  }

  function copyOwnKeys(target, source) {
    Object.keys(isObject(source) ? source : {}).forEach(function(key) {
      target[key] = source[key];
    });
    return target;
  }

  function unionOwnKeys(maps) {
    var seen = createMap();
    var keys = [];
    maps.forEach(function(map) {
      Object.keys(map || {}).forEach(function(key) {
        if (!hasOwn(seen, key)) {
          seen[key] = true;
          keys.push(key);
        }
      });
    });
    return keys;
  }

  function nowMs() {
    return Date.now();
  }

  function sleep(ms) {
    return new Promise(function(resolve) {
      setTimeout(resolve, ms);
    });
  }

  function normalizeInstallType(value) {
    return value === "development" || value === "normal" ? value : "unknown";
  }

  function getDriveConfig() {
    return root.ExtensityDriveConfig || {};
  }

  function isDriveWebAuthPreferred() {
    var config = getDriveConfig();
    return !!config.drivePreferWebAuth || false;
  }

  /**
   * Retrieves the extension identifier and normalized installation type.
   * @returns {Object} An object containing `extensionId` and `installType`.
   */
  async function getExtensionEnvironment() {
    var extensionId = chrome.runtime && chrome.runtime.id ? chrome.runtime.id : "";
    if (!chrome.management || typeof chrome.management.getSelf !== "function") {
      return {
        extensionId: extensionId,
        installType: "unknown"
      };
    }

    return new Promise(function(resolve) {
      chrome.management.getSelf(function(info) {
        if (chrome.runtime.lastError || !info) {
          resolve({
            extensionId: extensionId,
            installType: "unknown"
          });
          return;
        }
        resolve({
          extensionId: info.id || extensionId,
          installType: normalizeInstallType(info.installType)
        });
      });
    });
  }

  /**
   * Normalize sync category settings into a complete category-flag map.
   * @param {Object} flags - Optional category settings; missing categories use their default values.
   * @return {Object} A map containing a boolean flag for every supported category.
   */
  function normalizeCategoryFlags(flags) {
    var source = isObject(flags) ? flags : {};
    var normalized = {};
    CATEGORY_IDS.forEach(function(id) {
      if (Object.prototype.hasOwnProperty.call(source, id)) {
        normalized[id] = !!source[id];
      } else {
        normalized[id] = !!DEFAULT_CATEGORY_FLAGS[id];
      }
    });
    return normalized;
  }

  /**
   * Lists the enabled synchronization categories.
   * @param {Object} flags - Category enablement flags.
   * @return {string[]} The enabled category IDs.
   */
  function enabledCategoryList(flags) {
    return CATEGORY_IDS.filter(function(id) {
      return !!normalizeCategoryFlags(flags)[id];
    });
  }

  /**
   * Normalize Drive synchronization metadata for consistent state handling.
   * @param {*} meta - Metadata to normalize.
   * @return {Object} Metadata with normalized file identifiers, category timestamps, baseline categories, envelope version, and merge times.
   */
  function normalizeDriveMeta(meta) {
    var source = isObject(meta) ? meta : {};
    return {
      categoryTimestamps: isObject(source.categoryTimestamps) ? clone(source.categoryTimestamps) : {},
      fileId: source.fileId || null,
      fileModifiedTime: source.fileModifiedTime || null,
      fileSize: source.fileSize || null,
      fileVersion: source.fileVersion || null,
      baselineCategories: isObject(source.baselineCategories) ? clone(source.baselineCategories) : {},
      envelopeVersion: source.envelopeVersion || null,
      lastMergedAt: isObject(source.lastMergedAt) ? clone(source.lastMergedAt) : {}
    };
  }

  /**
   * Records the update time for a synchronization category.
   * @param {Object} meta - Drive synchronization metadata to normalize and update.
   * @param {string} categoryId - Category whose timestamp should be recorded.
   * @param {number} [timestamp] - Timestamp to store; defaults to the current time.
   * @return {Object} Updated Drive synchronization metadata.
   */
  function bumpCategoryTimestamp(meta, categoryId, timestamp) {
    var next = normalizeDriveMeta(meta);
    var at = typeof timestamp === "number" ? timestamp : nowMs();
    next.categoryTimestamps[categoryId] = at;
    return next;
  }

  /**
   * Normalizes a deletion-policy value, falling back to the safe additive default.
   * @param {*} value - The configured policy.
   * @return {string} A supported deletion policy.
   */
  function normalizeDeletionPolicy(value) {
    return DELETION_POLICIES.indexOf(value) === -1 ? DELETION_POLICY_ADDITIVE : value;
  }

  /**
   * Builds the synced Options payload. Applied to outgoing and incoming data alike, so a
   * Drive file written by an older version cannot set these keys on this device either.
   * @param {Object} options - Options as stored on this device or as read from Drive.
   * @return {Object} The options that are the user's settings and belong in the payload.
   */
  function buildOptionsCategoryPayload(options) {
    var payload = clone(options || {});
    DRIVE_SYNC_OPTION_KEYS.concat(DRIVE_DEVICE_LOCAL_OPTION_KEYS, DRIVE_NON_SYNCED_OPTION_KEYS).forEach(function(key) {
      delete payload[key];
    });
    Object.keys(payload).forEach(function(key) {
      if (key.indexOf("migration_") === 0) {
        delete payload[key];
      }
    });
    delete payload._syncOptionsUpdatedAt;
    return payload;
  }

  // Profile membership item keys encode the (profile name, extension ID) pair as JSON, so
  // no character in either part can be misread. Splitting a "name:id" key on a colon
  // corrupted profile names containing ":" and would silently move memberships already
  // stored under such names. Keys are internal: baselines store category data, not keys.
  var PROFILE_MEMBER_KEY_PREFIX = "member:";

  function profileMemberKey(profileName, extensionId) {
    return PROFILE_MEMBER_KEY_PREFIX + JSON.stringify([String(profileName), String(extensionId)]);
  }

  // Member order carries no meaning, so member lists travel sorted. Two devices that added
  // members in a different order would otherwise rewrite Drive on every sync.
  function sortedProfileMap(map) {
    var source = isObject(map) ? map : {};
    var sorted = createMap();
    Object.keys(source).forEach(function(profileName) {
      sorted[profileName] = Array.isArray(source[profileName]) ? source[profileName].slice().sort() : [];
    });
    return sorted;
  }

  function buildCategoryData(categoryId, context) {
    var options = context.options || {};
    var localState = context.localState || {};
    var profiles = context.profiles || {};

    if (categoryId === "options") {
      return buildOptionsCategoryPayload(options);
    }
    if (categoryId === "profiles") {
      return {
        map: sortedProfileMap(profiles.map),
        meta: clone(profiles.meta || {})
      };
    }
    if (categoryId === "aliases") {
      return clone(localState.aliases || {});
    }
    if (categoryId === "groups") {
      return {
        groupOrder: clone(localState.groupOrder || []),
        groups: clone(localState.groups || {})
      };
    }
    if (categoryId === "urlRules") {
      return clone(localState.urlRules || []);
    }
    if (categoryId === "history") {
      return clone(localState.eventHistory || []);
    }
    throw new Error("Unknown Drive sync category: " + categoryId);
  }

  function remoteIsNewer(localUpdatedAt, remoteUpdatedAt) {
    var localAt = typeof localUpdatedAt === "number" ? localUpdatedAt : 0;
    var remoteAt = typeof remoteUpdatedAt === "number" ? remoteUpdatedAt : 0;
    return remoteAt > localAt;
  }

  function mergeAliases(localData, remoteData, localUpdatedAt, remoteUpdatedAt) {
    var local = isObject(localData) ? localData : {};
    var remote = isObject(remoteData) ? remoteData : {};
    // Union all keys; shared keys resolve to the newer side (tie -> local).
    // Object.assign drops an own "__proto__" key, so copy onto a null-prototype map.
    var merged = createMap();
    if (remoteIsNewer(localUpdatedAt, remoteUpdatedAt)) {
      copyOwnKeys(merged, local);
      copyOwnKeys(merged, remote);
    } else {
      copyOwnKeys(merged, remote);
      copyOwnKeys(merged, local);
    }
    return merged;
  }

  function mergeUrlRules(localData, remoteData, localUpdatedAt, remoteUpdatedAt) {
    var local = Array.isArray(localData) ? localData : [];
    var remote = Array.isArray(remoteData) ? remoteData : [];
    var remoteNewer = remoteIsNewer(localUpdatedAt, remoteUpdatedAt);
    var remoteById = createMap();
    remote.forEach(function(rule) {
      if (rule && rule.id) {
        remoteById[rule.id] = rule;
      }
    });
    var localIds = createMap();
    var merged = [];
    // Local order first; shared ids resolve to the newer side.
    local.forEach(function(rule) {
      if (!rule || !rule.id) {
        return;
      }
      localIds[rule.id] = true;
      var counterpart = hasOwn(remoteById, rule.id) ? remoteById[rule.id] : null;
      if (counterpart && remoteNewer) {
        merged.push(clone(counterpart));
      } else {
        merged.push(clone(rule));
      }
    });
    // Remote-only rules appended, preserving remote order.
    remote.forEach(function(rule) {
      if (rule && rule.id && !hasOwn(localIds, rule.id)) {
        merged.push(clone(rule));
      }
    });
    return merged;
  }

  function mergeGroups(localData, remoteData, localUpdatedAt, remoteUpdatedAt) {
    var storage = getStorage();
    var local = isObject(localData) ? localData : {};
    var remote = isObject(remoteData) ? remoteData : {};
    var localGroups = isObject(local.groups) ? local.groups : {};
    var remoteGroups = isObject(remote.groups) ? remote.groups : {};
    var localOrder = Array.isArray(local.groupOrder) ? local.groupOrder : [];
    var remoteOrder = Array.isArray(remote.groupOrder) ? remote.groupOrder : [];
    var remoteNewer = remoteIsNewer(localUpdatedAt, remoteUpdatedAt);
    var mergedGroups = createMap();

    Object.keys(localGroups).forEach(function(groupId) {
      mergedGroups[groupId] = clone(localGroups[groupId]);
    });
    Object.keys(remoteGroups).forEach(function(groupId) {
      var remoteGroup = remoteGroups[groupId];
      if (!hasOwn(mergedGroups, groupId)) {
        mergedGroups[groupId] = clone(remoteGroup);
        return;
      }
      // Shared group: union extensionIds, take newer side's scalar fields.
      var base = remoteNewer ? clone(remoteGroup) : clone(mergedGroups[groupId]);
      base.extensionIds = storage.uniqueArray(
        [].concat(
          Array.isArray(mergedGroups[groupId].extensionIds) ? mergedGroups[groupId].extensionIds : [],
          Array.isArray(remoteGroup.extensionIds) ? remoteGroup.extensionIds : []
        )
      );
      mergedGroups[groupId] = base;
    });

    var groupOrder = [];
    var seenOrder = createMap();
    localOrder.forEach(function(groupId) {
      if (hasOwn(mergedGroups, groupId) && !hasOwn(seenOrder, groupId)) {
        seenOrder[groupId] = true;
        groupOrder.push(groupId);
      }
    });
    remoteOrder.forEach(function(groupId) {
      if (hasOwn(mergedGroups, groupId) && !hasOwn(seenOrder, groupId)) {
        seenOrder[groupId] = true;
        groupOrder.push(groupId);
      }
    });
    // Include any merged group ids missing from both order lists.
    Object.keys(mergedGroups).forEach(function(groupId) {
      if (!hasOwn(seenOrder, groupId)) {
        seenOrder[groupId] = true;
        groupOrder.push(groupId);
      }
    });

    return {
      groupOrder: groupOrder,
      groups: mergedGroups
    };
  }

  function mergeHistory(localData, remoteData) {
    var local = Array.isArray(localData) ? localData : [];
    var remote = Array.isArray(remoteData) ? remoteData : [];
    var byId = createMap();
    var order = [];
    [].concat(local, remote).forEach(function(entry) {
      if (!entry || !entry.id) {
        return;
      }
      if (!hasOwn(byId, entry.id)) {
        order.push(entry.id);
      }
      byId[entry.id] = entry;
    });
    var merged = order.map(function(id) {
      return clone(byId[id]);
    });
    merged.sort(function(left, right) {
      var leftTs = typeof left.timestamp === "number" ? left.timestamp : 0;
      var rightTs = typeof right.timestamp === "number" ? right.timestamp : 0;
      if (leftTs !== rightTs) {
        return leftTs - rightTs;
      }
      // Ties break by id, so every device builds the same order and the same 500-record cut.
      var leftId = String(left.id);
      var rightId = String(right.id);
      return leftId < rightId ? -1 : leftId > rightId ? 1 : 0;
    });
    // Keep the most recent records, mirroring history-logger.js truncation.
    return merged.slice(-HISTORY_MAX_RECORDS);
  }

  function mergeProfileMembership(localMap, remoteMap) {
    var storage = getStorage();
    var local = isObject(localMap) ? localMap : {};
    var remote = isObject(remoteMap) ? remoteMap : {};
    var merged = createMap();
    // Union membership arrays for every profile so no one-sided members are dropped.
    Object.keys(local).forEach(function(name) {
      merged[name] = storage.uniqueArray(local[name]);
    });
    Object.keys(remote).forEach(function(name) {
      if (hasOwn(merged, name)) {
        merged[name] = storage.uniqueArray([].concat(merged[name], remote[name] || []));
      } else {
        merged[name] = storage.uniqueArray(remote[name]);
      }
    });
    return merged;
  }

  function mergeProfiles(localData, remoteData, localUpdatedAt, remoteUpdatedAt) {
    var storage = getStorage();
    var local = isObject(localData) ? localData : {};
    var remote = isObject(remoteData) ? remoteData : {};
    var remoteNewer = remoteIsNewer(localUpdatedAt, remoteUpdatedAt);
    var localMeta = isObject(local.meta) ? local.meta : {};
    var remoteMeta = isObject(remote.meta) ? remote.meta : {};
    var unionedMap = mergeProfileMembership(local.map, remote.map);
    var mergedMeta;
    // Select metadata by category timestamp: newer side wins scalar conflicts (tie -> local).
    // mergeProfileMetaMaps(a, b) deep-merges with b winning, so put the losing side first.
    if (typeof storage.mergeProfileMetaMaps === "function") {
      mergedMeta = remoteNewer
        ? storage.mergeProfileMetaMaps(localMeta, remoteMeta)
        : storage.mergeProfileMetaMaps(remoteMeta, localMeta);
    } else {
      mergedMeta = remoteNewer
        ? Object.assign({}, localMeta, remoteMeta)
        : Object.assign({}, remoteMeta, localMeta);
    }
    return {
      map: typeof storage.normalizeProfileMap === "function"
        ? storage.normalizeProfileMap(unionedMap)
        : unionedMap,
      meta: mergedMeta
    };
  }

  /**
   * Merges local and remote options, preferring values from the newer source when conflicts occur.
   * @param {Object} localData - The local options data.
   * @param {Object} remoteData - The remote options data.
   * @param {number} localUpdatedAt - The local update timestamp.
   * @param {number} remoteUpdatedAt - The remote update timestamp.
   * @return {Object} The merged options data.
   */
  function mergeOptions(localData, remoteData, localUpdatedAt, remoteUpdatedAt) {
    var storage = getStorage();
    var local = isObject(localData) ? localData : {};
    var remote = isObject(remoteData) ? remoteData : {};
    var remoteNewer = remoteIsNewer(localUpdatedAt, remoteUpdatedAt);
    // Deep merge; the newer side wins scalar conflicts (tie -> local).
    if (typeof storage.mergeDefaults === "function") {
      return remoteNewer
        ? storage.mergeDefaults(local, remote)
        : storage.mergeDefaults(remote, local);
    }
    return remoteNewer
      ? Object.assign({}, local, remote)
      : Object.assign({}, remote, local);
  }

  /**
   * Merges local and remote data for a supported Drive sync category.
   * @param {string} categoryId - The category to merge.
   * @param {*} localData - The local category data.
   * @param {*} remoteData - The remote category data.
   * @param {number} localUpdatedAt - The local category update timestamp.
   * @param {number} remoteUpdatedAt - The remote category update timestamp.
   * @return {*} The merged category data.
   * @throws {Error} If the category is unsupported.
   */
  function mergeCategoryData(categoryId, localData, remoteData, localUpdatedAt, remoteUpdatedAt) {
    if (categoryId === "aliases") {
      return mergeAliases(localData, remoteData, localUpdatedAt, remoteUpdatedAt);
    }
    if (categoryId === "urlRules") {
      return mergeUrlRules(localData, remoteData, localUpdatedAt, remoteUpdatedAt);
    }
    if (categoryId === "groups") {
      return mergeGroups(localData, remoteData, localUpdatedAt, remoteUpdatedAt);
    }
    if (categoryId === "history") {
      return mergeHistory(localData, remoteData);
    }
    if (categoryId === "profiles") {
      return mergeProfiles(localData, remoteData, localUpdatedAt, remoteUpdatedAt);
    }
    if (categoryId === "options") {
      return mergeOptions(localData, remoteData, localUpdatedAt, remoteUpdatedAt);
    }
    throw new Error("Unknown Drive sync category: " + categoryId);
  }

  /**
   * Builds a versioned sync envelope for the enabled categories.
   * @param {Object} context - Local sync context containing category data and Drive metadata.
   * @param {Object} categoryFlags - Category enablement flags.
   * @param {string} writerId - Identifier for the envelope writer.
   * @return {Object} The envelope containing category data, timestamps, export time, version, and writer ID.
   */
  function buildEnvelope(context, categoryFlags, writerId) {
    var enabled = enabledCategoryList(categoryFlags);
    var meta = normalizeDriveMeta(context.driveSyncMeta);
    var categories = {};
    enabled.forEach(function(categoryId) {
      categories[categoryId] = {
        data: buildCategoryData(categoryId, context),
        updatedAt: typeof meta.categoryTimestamps[categoryId] === "number"
          ? meta.categoryTimestamps[categoryId]
          : 0
      };
    });

    return {
      categories: categories,
      exportedAt: nowMs(),
      version: ENVELOPE_VERSION,
      writerId: writerId || ""
    };
  }

  /**
   * Rebuilds a value with every object's keys in sorted order, leaving arrays in place.
   * @param {*} value - The value to canonicalize.
   * @return {*} An order-normalized copy of the value.
   */
  function canonicalize(value) {
    if (Array.isArray(value)) {
      return value.map(canonicalize);
    }
    if (!isObject(value)) {
      return value;
    }
    var result = createMap();
    Object.keys(value).sort().forEach(function(key) {
      result[key] = canonicalize(value[key]);
    });
    return result;
  }

  /**
   * Serializes a value as JSON for comparison and fingerprinting.
   * Object keys are sorted first so that two structurally identical values — one rebuilt
   * locally, one parsed back from Drive — serialize identically. Plain `JSON.stringify`
   * is key-order sensitive, which made unchanged data compare as changed.
   * @param {*} value - The value to serialize.
   * @return {string|undefined} The JSON representation, or `undefined` when serialization produces no result.
   */
  function stableSerialize(value) {
    return JSON.stringify(canonicalize(value));
  }

  /**
   * Computes a 32-bit FNV-1a hash of a string.
   * @param {string} text - The text to hash.
   * @return {string} The hash in hexadecimal form.
   */
  function hashText(text) {
    var source = String(text);
    var hash = 2166136261;
    for (var index = 0; index < source.length; index += 1) {
      hash ^= source.charCodeAt(index);
      hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0).toString(16);
  }

  /**
   * Determines whether two values have identical JSON representations.
   * @param {*} left - The first value to compare.
   * @param {*} right - The second value to compare.
   * @return {boolean} `true` if both values serialize identically, `false` otherwise.
   */
  function dataEqual(left, right) {
    return stableSerialize(left) === stableSerialize(right);
  }

  /**
   * Estimates the UTF-8 byte size of a serialized value.
   * @param {*} value - The value to serialize and measure.
   * @return {number} The estimated serialized size in bytes.
   */
  function estimatePayloadBytes(value) {
    return new TextEncoder().encode(stableSerialize(value) || "").length;
  }

  /**
   * Computes a deterministic hexadecimal fingerprint for a sync envelope's content.
   * Covers only each category's `data`. Everything else in an envelope moves for reasons
   * unrelated to what the user is syncing: `exportedAt` is stamped fresh by `buildEnvelope`
   * on every call, and each category's `updatedAt` is bumped by `touchDriveCategories` on
   * any local change (toggling an extension, a URL rule firing, saving options). Including
   * either made a preview's fingerprint differ from its own confirm call's fingerprint, so
   * confirms failed with `preview_stale` even though the data was identical.
   * @param {Object|null|undefined} envelope - The envelope to fingerprint.
   * @return {string} The envelope content's hexadecimal fingerprint.
   */
  function envelopeFingerprint(envelope) {
    if (!envelope) {
      return hashText(stableSerialize(null));
    }
    var categories = isObject(envelope.categories) ? envelope.categories : {};
    var data = {};
    Object.keys(categories).forEach(function(categoryId) {
      data[categoryId] = categories[categoryId] ? categories[categoryId].data : null;
    });
    return hashText(stableSerialize({
      categories: data,
      version: envelope.version,
      writerId: envelope.writerId
    }));
  }

  /**
   * Reads persisted preview confirmations, dropping any that have already expired.
   * @return {Promise<Object>} A map of confirmation token to confirmation record.
   */
  async function readPreviewConfirmations() {
    var result = await storageLocalGet(DRIVE_PREVIEW_CONFIRMATION_KEY);
    var stored = (result && result[DRIVE_PREVIEW_CONFIRMATION_KEY]) || {};
    var now = nowMs();
    var pruned = {};
    Object.keys(stored).forEach(function(token) {
      if (stored[token] && stored[token].expiresAt > now) {
        pruned[token] = stored[token];
      }
    });
    return pruned;
  }

  /**
   * Persists preview confirmation records to local storage.
   * @param {Object} confirmations - The confirmation records to persist.
   */
  async function writePreviewConfirmations(confirmations) {
    await storageLocalSet((function() {
      var payload = {};
      payload[DRIVE_PREVIEW_CONFIRMATION_KEY] = confirmations;
      return payload;
    })());
  }

  /**
   * Checks whether a manual Drive sync preview confirmation is currently outstanding.
   * Used to block automatic sync from writing to Drive (and bumping the file version)
   * in the gap between a manual preview call and its matching confirm call, which would
   * otherwise make the confirm call fail with `preview_stale` on essentially every attempt.
   * @return {Promise<boolean>} True if at least one non-expired confirmation record exists.
   */
  async function hasPendingPreviewConfirmation() {
    var confirmations = await readPreviewConfirmations();
    return Object.keys(confirmations).length > 0;
  }

  /**
   * Create a short-lived token for confirming a Drive sync preview.
   * Persisted in chrome.storage.local so the confirmation survives MV3 service-worker restarts.
   * @param {Object} details - Confirmation details associated with the token.
   * @return {Promise<string>} The generated confirmation token, valid for two minutes.
   */
  async function createPreviewConfirmation(details) {
    var token = "drive-preview-" + nowMs().toString(36) + "-" + crypto.randomUUID();
    var confirmations = await readPreviewConfirmations();
    confirmations[token] = Object.assign({ expiresAt: nowMs() + 2 * 60 * 1000 }, details);
    await writePreviewConfirmations(confirmations);
    return token;
  }

  /**
   * Validates and consumes a Drive sync preview confirmation.
   * @param {string} token - The confirmation token issued for the preview.
   * @param {Object} expected - The current sync details that must match the preview.
   * @throws {Error} If the token is missing, expired, already consumed, or does not match the expected sync details.
   */
  async function consumePreviewConfirmation(token, expected) {
    var confirmations = await readPreviewConfirmations();
    var record = token && confirmations[token];
    if (token && confirmations[token]) {
      delete confirmations[token];
      await writePreviewConfirmations(confirmations);
    }
    if (!record || record.expiresAt < nowMs()) {
      throw createDriveError("preview_stale", "The Drive sync preview expired. Refresh the preview and confirm again.");
    }
    if (
      record.direction !== expected.direction
      || record.localHash !== expected.localHash
      || String(record.remoteVersion || "") !== String(expected.remoteVersion || "")
      || record.resolution !== expected.resolution
    ) {
      throw createDriveError("preview_stale", "The Drive sync data changed after preview. Refresh the preview and confirm again.");
    }
  }

  /**
   * Stamp an envelope for its initial upload.
   * @param {Object} envelope - The envelope to clone and timestamp.
   * @return {Object} A cloned envelope with timestamps assigned to unstamped categories and the export time.
   */
  function stampEnvelopeForInitialUpload(envelope) {
    var next = clone(envelope);
    var stampedAt = nowMs();
    Object.keys(next.categories || {}).forEach(function(categoryId) {
      if (!next.categories[categoryId].updatedAt) {
        next.categories[categoryId].updatedAt = stampedAt;
      }
    });
    next.exportedAt = stampedAt;
    return next;
  }

  /**
   * Converts category data into an item map for comparison and merging.
   * @param {string} categoryId - The category whose items should be mapped.
   * @param {*} data - The category data to convert.
   * @return {Object} Items keyed by category-specific property, membership, metadata, group, or item identifiers.
   */
  function categoryItemMap(categoryId, data) {
    var result = createMap();
    if (categoryId === "options") {
      var options = isObject(data) ? buildOptionsCategoryPayload(data) : {};
      Object.keys(options).forEach(function(key) {
        result[key] = options[key];
      });
      return result;
    }
    if (categoryId === "aliases") {
      Object.keys(isObject(data) ? data : {}).forEach(function(key) {
        result[key] = data[key];
      });
      return result;
    }
    if (categoryId === "profiles") {
      var profileData = isObject(data) ? data : {};
      var profileMap = isObject(profileData.map) ? profileData.map : {};
      Object.keys(profileMap).forEach(function(profileName) {
        // The profile itself is an item, so a profile without members still exists.
        result["profile:" + profileName] = true;
        (Array.isArray(profileMap[profileName]) ? profileMap[profileName] : []).forEach(function(extensionId) {
          result[profileMemberKey(profileName, extensionId)] = true;
        });
      });
      Object.keys(profileData.meta || {}).forEach(function(profileName) {
        result["meta:" + profileName] = profileData.meta[profileName];
      });
      return result;
    }
    if (categoryId === "groups") {
      var groupData = isObject(data) ? data : {};
      Object.keys(groupData.groups || {}).forEach(function(groupId) {
        result[groupId] = groupData.groups[groupId];
      });
      return result;
    }
    // Array categories (urlRules, history). Items without an id are keyed by their content
    // rather than their array position: with positional keys, inserting one item at the
    // front re-keys every later item, so the three-way merge reports them all as changed on
    // both sides and invents conflicts. Repeated identical items get a stable occurrence
    // suffix so duplicates survive the round trip.
    var list = Array.isArray(data) ? data : [];
    arrayItemKeys(list).forEach(function(key, index) {
      result[key] = list[index];
    });
    return result;
  }

  /**
   * Lists the item keys of an array category in array order, as categoryItemMap keys them.
   * @param {*} data - The array category data.
   * @return {string[]} One key per array entry, in the same order.
   */
  function arrayItemKeys(data) {
    var keys = [];
    var seen = createMap();
    var duplicateCounts = createMap();
    (Array.isArray(data) ? data : []).forEach(function(item) {
      var id = item && (item.id || item.eventId || item.timestamp);
      var key = id ? String(id) : "content:" + hashText(stableSerialize(item));
      if (Object.prototype.hasOwnProperty.call(seen, key)) {
        duplicateCounts[key] = (duplicateCounts[key] || 1) + 1;
        key = key + "#" + duplicateCounts[key];
      }
      seen[key] = true;
      keys.push(key);
    });
    return keys;
  }

  /**
   * Merges the order of an ordered collection that may have been edited on both sides.
   * The local order wins only when this device alone reordered the items all three lists
   * share; otherwise the Drive order wins, so two devices never keep rewriting Drive with
   * their own order. Ids present only on the other side are placed after their nearest
   * preceding neighbour from that side, or at the front when they have none.
   * @param {string[]} baseOrder - Order at the last successful sync.
   * @param {string[]} localOrder - Order on this device.
   * @param {string[]} remoteOrder - Order in the Drive file.
   * @return {string[]} The merged order, containing every id of both sides once.
   */
  function mergeOrder(baseOrder, localOrder, remoteOrder) {
    var base = Array.isArray(baseOrder) ? baseOrder : [];
    var local = Array.isArray(localOrder) ? localOrder : [];
    var remote = Array.isArray(remoteOrder) ? remoteOrder : [];
    var shared = base.filter(function(id) {
      return local.indexOf(id) !== -1 && remote.indexOf(id) !== -1;
    });
    function sharedOrderOf(list) {
      return list.filter(function(id) {
        return shared.indexOf(id) !== -1;
      });
    }
    var localReordered = !dataEqual(sharedOrderOf(local), shared);
    var remoteReordered = !dataEqual(sharedOrderOf(remote), shared);
    var primary = localReordered && !remoteReordered ? local : remote;
    var secondary = primary === local ? remote : local;
    var merged = [];
    primary.forEach(function(id) {
      if (merged.indexOf(id) === -1) {
        merged.push(id);
      }
    });
    secondary.forEach(function(id, index) {
      if (merged.indexOf(id) !== -1) {
        return;
      }
      var position = 0;
      for (var back = index - 1; back >= 0; back -= 1) {
        var neighbour = merged.indexOf(secondary[back]);
        if (neighbour !== -1) {
          position = neighbour + 1;
          break;
        }
      }
      merged.splice(position, 0, id);
    });
    return merged;
  }

  function categoryOrder(categoryId, data) {
    if (categoryId === "groups") {
      return isObject(data) && Array.isArray(data.groupOrder) ? data.groupOrder : [];
    }
    return arrayItemKeys(data);
  }

  /**
   * Rebuilds merged category data, merging the order of ordered categories (URL rules,
   * groups) instead of taking one side's order.
   * @param {string} categoryId - The category being rebuilt.
   * @param {Object} items - Merged items keyed as categoryItemMap keys them.
   * @param {*} baseData - Category data at the last successful sync.
   * @param {*} localData - Category data on this device.
   * @param {*} remoteData - Category data in the Drive file.
   * @return {Object|Array} The rebuilt category data.
   */
  function orderedCategoryData(categoryId, items, baseData, localData, remoteData) {
    if (categoryId !== "urlRules" && categoryId !== "groups") {
      return categoryDataFromItemMap(categoryId, items);
    }
    var order = mergeOrder(
      categoryOrder(categoryId, baseData),
      categoryOrder(categoryId, localData),
      categoryOrder(categoryId, remoteData)
    ).filter(function(key) {
      return Object.prototype.hasOwnProperty.call(items, key);
    });
    Object.keys(items).forEach(function(key) {
      if (order.indexOf(key) === -1) {
        order.push(key);
      }
    });
    if (categoryId === "groups") {
      return categoryDataFromItemMap(categoryId, items, { groupOrder: clone(order) });
    }
    return clone(order.map(function(key) {
      return items[key];
    }));
  }

  /**
   * Reconstructs category data from an item map.
   * @param {string} categoryId - The category whose data shape should be reconstructed.
   * @param {Object} items - Item data keyed by category-specific identifiers.
   * @param {Object} [template] - Optional group data used to preserve existing group order.
   * @return {Object|Array} The reconstructed category data.
   */
  function categoryDataFromItemMap(categoryId, items, template) {
    if (categoryId === "options" || categoryId === "aliases") {
      return clone(items);
    }
    if (categoryId === "profiles") {
      var profiles = { map: createMap(), meta: createMap() };
      Object.keys(items).forEach(function(key) {
        if (key.indexOf("profile:") === 0 && items[key]) {
          var existingName = key.slice(8);
          profiles.map[existingName] = hasOwn(profiles.map, existingName) ? profiles.map[existingName] : [];
        } else if (key.indexOf(PROFILE_MEMBER_KEY_PREFIX) === 0 && items[key]) {
          var member = JSON.parse(key.slice(PROFILE_MEMBER_KEY_PREFIX.length));
          var profileName = member[0];
          var extensionId = member[1];
          var members = hasOwn(profiles.map, profileName) && Array.isArray(profiles.map[profileName])
            ? profiles.map[profileName]
            : [];
          profiles.map[profileName] = members.concat([extensionId]);
        } else if (key.indexOf("meta:") === 0) {
          profiles.meta[key.slice(5)] = clone(items[key]);
        }
      });
      profiles.map = sortedProfileMap(profiles.map);
      return profiles;
    }
    if (categoryId === "groups") {
      var groups = clone(items);
      var previousOrder = template && Array.isArray(template.groupOrder) ? template.groupOrder : [];
      var groupOrder = previousOrder.filter(function(id) {
        return Object.prototype.hasOwnProperty.call(groups, id);
      });
      Object.keys(groups).forEach(function(id) {
        if (groupOrder.indexOf(id) === -1) {
          groupOrder.push(id);
        }
      });
      return { groupOrder: groupOrder, groups: groups };
    }
    return Object.keys(items).map(function(key) {
      return clone(items[key]);
    });
  }

  /**
   * Builds an item-level three-way merge of enabled categories and records conflicting changes.
   * @param {Object} localEnvelope - The current local envelope.
   * @param {Object} remoteEnvelope - The remote envelope.
   * @param {Object} baselineCategories - Category snapshots from the last successful merge.
   * @param {Object} categoryFlags - Flags identifying categories to merge.
   * @param {string} resolution - Conflict resolution mode; `"keep_remote"` selects remote values for conflicts, while other modes select local values.
   * @param {string} writerId - Identifier for the envelope writer.
   * @param {string} [deletionPolicy] - `"mirror"` propagates deletions to the other side;
   *   anything else (including omitted) uses the safe `"additive"` default, under which an
   *   item deleted on one side survives while the other side still has it.
   * @return {Object} An object containing `conflicts`, an array of item-level conflict records;
   *   `envelope`, the merged envelope for Drive and the baseline; and `localEnvelope`, what
   *   this device keeps. The two differ only under the additive policy, for items this device
   *   deleted that Drive still has: Drive keeps them for other devices, this device does not.
   */
  function buildThreeWayEnvelope(localEnvelope, remoteEnvelope, baselineCategories, categoryFlags, resolution, writerId, deletionPolicy) {
    var result = { categories: {}, exportedAt: nowMs(), version: ENVELOPE_VERSION, writerId: writerId || "" };
    var localResult = { categories: {}, exportedAt: result.exportedAt, version: ENVELOPE_VERSION, writerId: writerId || "" };
    var conflicts = [];
    var additiveOnly = normalizeDeletionPolicy(deletionPolicy) === DELETION_POLICY_ADDITIVE;
    var localCategories = localEnvelope && isObject(localEnvelope.categories) ? localEnvelope.categories : {};
    var remoteCategories = remoteEnvelope && isObject(remoteEnvelope.categories) ? remoteEnvelope.categories : {};
    enabledCategoryList(categoryFlags).forEach(function(categoryId) {
      var localPresent = Object.prototype.hasOwnProperty.call(localCategories, categoryId);
      // A remote category whose data has the wrong shape is treated as absent: reading it as
      // an empty collection would delete every local item under the mirror policy.
      var remotePresent = Object.prototype.hasOwnProperty.call(remoteCategories, categoryId)
        && isObject(remoteCategories[categoryId])
        && isApplicableCategoryData(categoryId, remoteCategories[categoryId].data);
      var localCategory = localCategories[categoryId] || { data: null, updatedAt: 0 };
      var remoteCategory = remoteCategories[categoryId] || { data: null, updatedAt: 0 };

      // A category absent from one side means that device did not sync it — most often
      // because the user unchecked it there. It must never be read as "that side deleted
      // every item", which silently wiped the whole category on every other device.
      if (localPresent !== remotePresent) {
        var presentCategory = localPresent ? localCategory : remoteCategory;
        result.categories[categoryId] = {
          data: clone(presentCategory.data),
          updatedAt: presentCategory.updatedAt || nowMs()
        };
        return;
      }
      if (!localPresent && !remotePresent) {
        return;
      }
      if (categoryId === "history") {
        // History is a rolling log: union by id, sorted by time, newest records kept.
        // Turnover is normal for a log, so it takes no part in conflicts or deletion policy.
        result.categories[categoryId] = {
          data: mergeHistory(localCategory.data, remoteCategory.data),
          updatedAt: Math.max(localCategory.updatedAt || 0, remoteCategory.updatedAt || 0) || nowMs()
        };
        return;
      }

      var baseData = baselineCategories && baselineCategories[categoryId];
      var baseItems = categoryItemMap(categoryId, baseData);
      var localItems = categoryItemMap(categoryId, localCategory.data);
      var remoteItems = categoryItemMap(categoryId, remoteCategory.data);
      var mergedItems = createMap();
      var localResultItems = createMap();
      var keys = unionOwnKeys([baseItems, localItems, remoteItems]);
      keys.forEach(function(itemId) {
        var baseHas = Object.prototype.hasOwnProperty.call(baseItems, itemId);
        var localHas = Object.prototype.hasOwnProperty.call(localItems, itemId);
        var remoteHas = Object.prototype.hasOwnProperty.call(remoteItems, itemId);
        var localChanged = localHas !== baseHas || (localHas && !dataEqual(localItems[itemId], baseItems[itemId]));
        var remoteChanged = remoteHas !== baseHas || (remoteHas && !dataEqual(remoteItems[itemId], baseItems[itemId]));
        var chooseRemote = false;
        // Under the additive policy delete-versus-edit has a determined outcome (the edit
        // survives on Drive, the deleting device stays without it), so it is not a conflict.
        var deleteVersusEdit = additiveOnly && localHas !== remoteHas;
        if (
          localChanged && remoteChanged && !deleteVersusEdit
          && (localHas !== remoteHas || !dataEqual(localItems[itemId], remoteItems[itemId]))
        ) {
          conflicts.push({
            categoryId: categoryId,
            itemId: itemId,
            label: (CATEGORY_LABELS[categoryId] || categoryId) + " / " + itemId,
            localDeleted: !localHas,
            remoteDeleted: !remoteHas,
            localUpdatedAt: localCategory.updatedAt || 0,
            remoteUpdatedAt: remoteCategory.updatedAt || 0
          });
          chooseRemote = resolution === "keep_remote";
        } else {
          chooseRemote = remoteChanged && !localChanged;
        }
        var chosenHas = chooseRemote ? remoteHas : localChanged ? localHas : remoteHas;
        var chosenValue = chooseRemote ? remoteItems[itemId] : localChanged ? localItems[itemId] : remoteItems[itemId];
        if (additiveOnly && !chosenHas && (localHas || remoteHas)) {
          // Additive policy: a delete on one side never removes an item that still exists on
          // the other. Keep the surviving copy, preferring the side that still has content.
          chosenHas = true;
          chosenValue = localHas ? localItems[itemId] : remoteItems[itemId];
        }
        if (chosenHas) {
          mergedItems[itemId] = clone(chosenValue);
        }
        // Additive policy: an item this device deleted stays deleted here, even though Drive
        // keeps it for the devices that still have it.
        var deletedHere = additiveOnly && baseHas && !localHas;
        if (chosenHas && !deletedHere) {
          localResultItems[itemId] = clone(chosenValue);
        }
      });
      if (categoryId === "profiles" && additiveOnly) {
        // A profile deleted here stays deleted here, even when another device has since
        // added members or appearance settings to it.
        Object.keys(baseItems).forEach(function(itemId) {
          if (itemId.indexOf("profile:") !== 0 || Object.prototype.hasOwnProperty.call(localItems, itemId)) {
            return;
          }
          var deletedProfileName = itemId.slice(8);
          Object.keys(localResultItems).forEach(function(resultItemId) {
            var isMember = resultItemId.indexOf(PROFILE_MEMBER_KEY_PREFIX) === 0
              && JSON.parse(resultItemId.slice(PROFILE_MEMBER_KEY_PREFIX.length))[0] === deletedProfileName;
            if (isMember || resultItemId === "meta:" + deletedProfileName) {
              delete localResultItems[resultItemId];
            }
          });
        });
      }
      var updatedAt = Math.max(localCategory.updatedAt || 0, remoteCategory.updatedAt || 0) || nowMs();
      result.categories[categoryId] = {
        data: orderedCategoryData(categoryId, mergedItems, baseData, localCategory.data, remoteCategory.data),
        updatedAt: updatedAt
      };
      localResult.categories[categoryId] = {
        data: orderedCategoryData(categoryId, localResultItems, baseData, localCategory.data, remoteCategory.data),
        updatedAt: updatedAt
      };
    });
    Object.keys(result.categories).forEach(function(categoryId) {
      if (!Object.prototype.hasOwnProperty.call(localResult.categories, categoryId)) {
        localResult.categories[categoryId] = clone(result.categories[categoryId]);
      }
    });
    return { conflicts: conflicts, envelope: result, localEnvelope: localResult };
  }

  /**
   * Summarize item-level changes between two versions of a category.
   * @param {string} categoryId - The category whose items are being compared.
   * @param {*} beforeData - The earlier category data.
   * @param {*} afterData - The later category data.
   * @return {Object} Change counts, item counts, estimated payload sizes, category ID, and deletion percentage.
   */
  function buildCategoryChange(categoryId, beforeData, afterData) {
    var before = categoryItemMap(categoryId, beforeData);
    var after = categoryItemMap(categoryId, afterData);
    var beforeKeys = Object.keys(before);
    var afterKeys = Object.keys(after);
    var added = afterKeys.filter(function(key) {
      return !Object.prototype.hasOwnProperty.call(before, key);
    }).length;
    var deleted = beforeKeys.filter(function(key) {
      return !Object.prototype.hasOwnProperty.call(after, key);
    }).length;
    var changed = afterKeys.filter(function(key) {
      return Object.prototype.hasOwnProperty.call(before, key) && !dataEqual(before[key], after[key]);
    }).length;
    return {
      added: added,
      afterBytes: estimatePayloadBytes(afterData),
      afterCount: afterKeys.length,
      beforeBytes: estimatePayloadBytes(beforeData),
      beforeCount: beforeKeys.length,
      categoryId: categoryId,
      changed: changed,
      deleted: deleted,
      deletionPercent: beforeKeys.length ? Math.round((deleted / beforeKeys.length) * 10000) / 100 : 0
    };
  }

  /**
   * Summarize data changes for each enabled synchronization category.
   * @param {Object} beforeEnvelope - The earlier synchronization envelope.
   * @param {Object} afterEnvelope - The later synchronization envelope.
   * @param {Object} categoryFlags - Flags identifying enabled categories.
   * @return {Array<Object>} Change summaries for the enabled categories.
   */
  function buildChangeSummary(beforeEnvelope, afterEnvelope, categoryFlags) {
    var beforeCategories = beforeEnvelope && beforeEnvelope.categories || {};
    var afterCategories = afterEnvelope && afterEnvelope.categories || {};
    return enabledCategoryList(categoryFlags).map(function(categoryId) {
      return buildCategoryChange(
        categoryId,
        beforeCategories[categoryId] && beforeCategories[categoryId].data,
        afterCategories[categoryId] && afterCategories[categoryId].data
      );
    });
  }

  /**
   * Detects whether a category change exceeds the configured failsafe limits.
   * Only destructive changes count. Pure additions are never a violation — the safeguard is
   * presented to users as "Protect destructive changes", and blocking a first automatic sync
   * from a device that simply has many extensions or rules was a false positive.
   * @param {Array<Object>} summary - Category change summaries containing item counts and deletion statistics.
   * @param {Object} [options] - Failsafe settings, including threshold and automatic-trigger behavior.
   * @return {Object|null} The first violating category summary with its label and threshold, or `null` when no violation is found.
   */
  function findFailsafeViolation(summary, options) {
    if (options && options.driveFailsafeEnabled === false) {
      return null;
    }
    var threshold = Math.max(1, Math.min(100, Number(options && options.driveFailsafeThresholdPercent) || 20));
    for (var index = 0; index < summary.length; index += 1) {
      var entry = summary[index];
      // History is a rolling log capped at its newest records; turnover is not data loss.
      if (entry.categoryId === "history") {
        continue;
      }
      if (
        (entry.beforeCount > 0 && entry.afterCount === 0)
        || entry.deleted >= DRIVE_FAILSAFE_ABSOLUTE_DELETIONS
        || (entry.deleted >= DRIVE_FAILSAFE_MIN_ITEMS && entry.deletionPercent >= threshold)
        || (
          options && options.driveAutomaticTrigger
          && entry.beforeCount > 0
          && entry.changed + entry.deleted >= DRIVE_FAILSAFE_MIN_ITEMS
          && (entry.changed + entry.deleted) / entry.beforeCount * 100 >= threshold
        )
      ) {
        return Object.assign({
          label: CATEGORY_LABELS[entry.categoryId] || entry.categoryId,
          thresholdPercent: threshold
        }, entry);
      }
    }
    return null;
  }

  /**
   * Creates a structured record for a pending Drive sync conflict.
   * @param {Array} conflicts - Conflict details to include.
   * @param {Object|null} file - Remote Drive file metadata, if available.
   * @param {Object} localEnvelope - Local envelope used to calculate the payload summary.
   * @param {string} reason - Conflict cause, defaulting to `"divergence"`.
   * @param {string} trigger - Event that initiated the sync, defaulting to `"manual"`.
   * @param {Object} details - Additional fields to merge into the record.
   * @return {Object} The pending conflict record with conflict details, detection time, file metadata, local payload summary, reason, and trigger.
   */
  function buildPendingConflict(conflicts, file, localEnvelope, reason, trigger, details) {
    return Object.assign({
      categories: clone(conflicts || []),
      detectedAt: nowMs(),
      file: file ? {
        id: file.id || null,
        modifiedTime: file.modifiedTime || null,
        size: file.size || null,
        version: file.version || null
      } : null,
      localSummary: {
        bytes: estimatePayloadBytes(localEnvelope),
        updatedAt: localEnvelope && localEnvelope.exportedAt || nowMs()
      },
      reason: reason || "divergence",
      trigger: trigger || "manual"
    }, details || {});
  }

  /**
   * Produces a human-readable, reason-specific description of a pending Drive sync conflict.
   * @param {Object|null} conflict - The pending conflict record, or null/undefined.
   * @return {string} A non-blank message describing the conflict, or an empty string when there is no conflict.
   */
  function describeDrivePendingConflict(conflict) {
    if (!conflict) {
      return "";
    }
    var reason = conflict.reason || "divergence";
    switch (reason) {
      case "divergence": {
        var labels = (Array.isArray(conflict.categories) ? conflict.categories : []).map(function(entry) {
          return entry.label || entry.categoryId;
        });
        return labels.length
          ? "Sync conflict in: " + labels.join(", ") + ". Choose which copy to keep."
          : "Sync conflict detected, but no changed items were reported. Choose which copy to keep, or Cancel.";
      }
      case "duplicate_remote_files": {
        var count = Array.isArray(conflict.duplicateFiles) ? conflict.duplicateFiles.length : 0;
        return "Found " + count + " Google Drive sync files instead of one. This folder is hidden from the normal Google Drive interface, so delete the extra file(s) below, then click Cancel and try Sync again. Keep this device / Use Drive copy can't resolve this.";
      }
      case "schema_regression":
        return "The Google Drive copy uses an older data format than this device. Verify this is the correct Drive account and file, then click Cancel and try again. Keep this device / Use Drive copy can't resolve this automatically.";
      case "failsafe": {
        var failsafe = conflict.failsafe || {};
        return "Sync paused: this change would delete or replace " + (failsafe.deleted || 0) + " of " +
          (failsafe.beforeCount || 0) + " items in " + (failsafe.label || failsafe.categoryId || "a category") +
          " (" + (failsafe.deletionPercent || 0) + "%, threshold " + (failsafe.thresholdPercent || 0) +
          "%). Adjust \"Protect destructive changes\" in Settings if this is intentional, then Cancel and retry.";
      }
      case "transaction_recovered":
        return "A sync was interrupted before it finished, so this device was restored to how it was before that sync. Click Cancel, check your data, then Sync again.";
      case "transaction_recovery_missing_backup":
        return "A sync was interrupted before it finished, and the backup needed to restore this device is missing. Check your data, then click Cancel and Sync again.";
      default:
        throw new Error("Unhandled Drive conflict reason: " + reason);
    }
  }

  /**
   * Determines whether a pending Drive sync conflict can be resolved via Keep this device / Use Drive copy.
   * @param {Object|null} conflict - The pending conflict record, or null/undefined.
   * @return {boolean} True only for item-level (`"divergence"`) conflicts.
   */
  function isDriveConflictResolvable(conflict) {
    return !!conflict && (conflict.reason || "divergence") === "divergence";
  }

  /**
   * Identifies enabled categories changed locally and remotely since the last merge.
   * @param {Object} localMeta - Local Drive sync metadata containing category timestamps and merge timestamps.
   * @param {Object} remoteEnvelope - Remote sync envelope containing category update timestamps.
   * @param {Object} categoryFlags - Category enablement flags used to limit conflict detection.
   * @return {Array<Object>} Conflict records containing the category ID, label, and local and remote update timestamps.
   */
  function detectConflicts(localMeta, remoteEnvelope, categoryFlags) {
    var enabled = enabledCategoryList(categoryFlags);
    var mergedAt = normalizeDriveMeta(localMeta).lastMergedAt;
    var localTimestamps = normalizeDriveMeta(localMeta).categoryTimestamps;
    var remoteCategories = remoteEnvelope && isObject(remoteEnvelope.categories) ? remoteEnvelope.categories : {};
    var conflicts = [];

    enabled.forEach(function(categoryId) {
      var localUpdatedAt = localTimestamps[categoryId] || 0;
      var remoteCategory = remoteCategories[categoryId];
      var remoteUpdatedAt = remoteCategory && typeof remoteCategory.updatedAt === "number"
        ? remoteCategory.updatedAt
        : 0;
      var baseline = mergedAt[categoryId] || 0;
      var localChanged = localUpdatedAt > baseline;
      var remoteChanged = remoteUpdatedAt > baseline;

      if (localChanged && remoteChanged) {
        conflicts.push({
          categoryId: categoryId,
          label: CATEGORY_LABELS[categoryId] || categoryId,
          localUpdatedAt: localUpdatedAt,
          remoteUpdatedAt: remoteUpdatedAt
        });
      }
    });

    return conflicts;
  }

  /**
   * Reports whether a category's payload has the shape that category requires.
   * Data that fails this check is skipped rather than applied: substituting an empty
   * object or array for a malformed payload would clear the user's real data, and a
   * corrupt Drive file must never be able to erase a device.
   * @param {string} categoryId - The category to check.
   * @param {*} categoryData - The payload to validate.
   * @return {boolean} True when the payload can be applied safely.
   * @throws {Error} If the category is unsupported.
   */
  function isApplicableCategoryData(categoryId, categoryData) {
    if (categoryId === "options" || categoryId === "aliases") {
      return isObject(categoryData);
    }
    if (categoryId === "profiles") {
      return isObject(categoryData) && isObject(categoryData.map);
    }
    if (categoryId === "groups") {
      return isObject(categoryData) && isObject(categoryData.groups);
    }
    if (categoryId === "urlRules" || categoryId === "history") {
      return Array.isArray(categoryData);
    }
    throw new Error("Unknown Drive sync category: " + categoryId);
  }

  function applyCategoryToPatches(categoryId, categoryData, patches) {
    if (!isApplicableCategoryData(categoryId, categoryData)) {
      return false;
    }
    if (categoryId === "options") {
      patches.syncOptions = Object.assign(patches.syncOptions || {}, buildOptionsCategoryPayload(categoryData));
      return true;
    }
    if (categoryId === "profiles") {
      patches.profiles = {
        map: categoryData.map,
        meta: isObject(categoryData.meta) ? categoryData.meta : {}
      };
      return true;
    }
    if (categoryId === "aliases") {
      patches.localState = patches.localState || {};
      patches.localState.aliases = categoryData;
      return true;
    }
    if (categoryId === "groups") {
      patches.localState = patches.localState || {};
      patches.localState.groupOrder = Array.isArray(categoryData.groupOrder) ? categoryData.groupOrder : [];
      patches.localState.groups = categoryData.groups;
      return true;
    }
    if (categoryId === "urlRules") {
      patches.localState = patches.localState || {};
      patches.localState.urlRules = categoryData;
      return true;
    }
    patches.localState = patches.localState || {};
    patches.localState.eventHistory = categoryData;
    return true;
  }

  /**
   * Builds local-state patches from the enabled categories in a sync envelope.
   * @param {Object} envelope - The sync envelope containing category data.
   * @param {Object} categoryFlags - Boolean flags indicating which categories to include.
   * @return {Object} Patches for applying the enabled category data to local state.
   */
  function buildPatchesFromEnvelope(envelope, categoryFlags) {
    var enabled = enabledCategoryList(categoryFlags);
    var patches = {};
    var remoteCategories = envelope && isObject(envelope.categories) ? envelope.categories : {};

    enabled.forEach(function(categoryId) {
      var remoteCategory = remoteCategories[categoryId];
      if (!remoteCategory) {
        return;
      }
      applyCategoryToPatches(categoryId, remoteCategory.data, patches);
    });

    return patches;
  }

  /**
   * Builds storage patches representing the enabled categories in the local context.
   * @param {Object} context - The local synchronization context.
   * @param {Object} categoryFlags - Flags identifying the categories to include.
   * @return {Object} Patches containing the selected local synchronization data.
   */
  function buildPatchesFromLocal(context, categoryFlags) {
    return buildPatchesFromEnvelope(buildEnvelope(context, categoryFlags, ""), categoryFlags);
  }

  /**
   * Determines whether merged data differs from the reference envelope for any enabled category.
   * @param {Object} mergedEnvelope - The envelope containing the merged category data.
   * @param {Object} referenceEnvelope - The envelope containing the data to compare.
   * @param {Object} categoryFlags - Category enablement flags.
   * @return {boolean} `true` if any enabled category differs, `false` otherwise.
   */
  function mergedDataDiffers(mergedEnvelope, referenceEnvelope, categoryFlags) {
    var enabled = enabledCategoryList(categoryFlags);
    var mergedCategories = mergedEnvelope && isObject(mergedEnvelope.categories) ? mergedEnvelope.categories : {};
    var refCategories = referenceEnvelope && isObject(referenceEnvelope.categories) ? referenceEnvelope.categories : {};
    return enabled.some(function(categoryId) {
      var mergedCategory = mergedCategories[categoryId];
      var refCategory = refCategories[categoryId];
      var mergedValue = mergedCategory ? mergedCategory.data : undefined;
      var refValue = refCategory ? refCategory.data : undefined;
      return !dataEqual(mergedValue, refValue);
    });
  }

  /**
   * Merges enabled category data from local and remote sync envelopes.
   * @param {Object} localEnvelope - The local sync envelope.
   * @param {Object} remoteEnvelope - The remote sync envelope.
   * @param {Object} categoryFlags - Flags identifying categories to include.
   * @param {string} writerId - Identifier of the envelope writer.
   * @return {Object} A versioned envelope containing merged categories, export time, and writer identifier.
   */
  function buildMergedEnvelope(localEnvelope, remoteEnvelope, categoryFlags, writerId) {
    var enabled = enabledCategoryList(categoryFlags);
    var localCategories = localEnvelope && isObject(localEnvelope.categories) ? localEnvelope.categories : {};
    var remoteCategories = remoteEnvelope && isObject(remoteEnvelope.categories) ? remoteEnvelope.categories : {};
    var categories = {};

    enabled.forEach(function(categoryId) {
      var localCategory = localCategories[categoryId];
      var remoteCategory = remoteCategories[categoryId];
      var localUpdatedAt = localCategory && typeof localCategory.updatedAt === "number" ? localCategory.updatedAt : 0;
      var remoteUpdatedAt = remoteCategory && typeof remoteCategory.updatedAt === "number" ? remoteCategory.updatedAt : 0;

      if (!remoteCategory && !localCategory) {
        return;
      }
      if (!remoteCategory) {
        categories[categoryId] = {
          data: clone(localCategory.data),
          updatedAt: localUpdatedAt || nowMs()
        };
        return;
      }
      if (!localCategory) {
        categories[categoryId] = {
          data: clone(remoteCategory.data),
          updatedAt: remoteUpdatedAt || nowMs()
        };
        return;
      }

      categories[categoryId] = {
        data: mergeCategoryData(categoryId, localCategory.data, remoteCategory.data, localUpdatedAt, remoteUpdatedAt),
        updatedAt: Math.max(localUpdatedAt, remoteUpdatedAt) || nowMs()
      };
    });

    return {
      categories: categories,
      exportedAt: nowMs(),
      version: ENVELOPE_VERSION,
      writerId: writerId || ""
    };
  }

  /**
   * Resolves specified category conflicts in a synchronization envelope.
   * @param {Object} localEnvelope - The local synchronization envelope.
   * @param {Object} remoteEnvelope - The remote synchronization envelope.
   * @param {Object} categoryFlags - Category enablement flags.
   * @param {Array<Object>} conflicts - Conflicts identifying categories to resolve.
   * @param {string} resolution - Resolution mode; `"keep_remote"` selects remote category data, while other values select local data.
   * @param {string} writerId - Identifier for the envelope writer.
   * @return {Object} The merged envelope with conflicting categories resolved and a refreshed export timestamp.
   */
  function buildResolvedEnvelope(localEnvelope, remoteEnvelope, categoryFlags, conflicts, resolution, writerId) {
    var merged = buildMergedEnvelope(localEnvelope, remoteEnvelope, categoryFlags, writerId);
    var localCategories = localEnvelope && localEnvelope.categories || {};
    var remoteCategories = remoteEnvelope && remoteEnvelope.categories || {};
    (conflicts || []).forEach(function(conflict) {
      var categoryId = conflict.categoryId;
      var chosen = resolution === "keep_remote" ? remoteCategories[categoryId] : localCategories[categoryId];
      if (chosen) {
        merged.categories[categoryId] = clone(chosen);
      }
    });
    merged.exportedAt = nowMs();
    return merged;
  }

  /**
   * Copies the Drive categories this device does not sync into an envelope about to be
   * written, so unchecking a category here never removes it for the devices that sync it.
   * @param {Object} envelope - The envelope to write.
   * @param {Object} remoteEnvelope - The envelope currently in the Drive file.
   * @param {Object} categoryFlags - This device's category flags.
   * @return {Object} A copy of `envelope` that also carries those categories unchanged.
   */
  function withUnsyncedRemoteCategories(envelope, remoteEnvelope, categoryFlags) {
    var enabled = enabledCategoryList(categoryFlags);
    var remoteCategories = remoteEnvelope && isObject(remoteEnvelope.categories) ? remoteEnvelope.categories : {};
    var next = clone(envelope);
    next.categories = isObject(next.categories) ? next.categories : {};
    Object.keys(remoteCategories).forEach(function(categoryId) {
      if (enabled.indexOf(categoryId) === -1 && !Object.prototype.hasOwnProperty.call(next.categories, categoryId)) {
        next.categories[categoryId] = clone(remoteCategories[categoryId]);
      }
    });
    return next;
  }

  /**
   * Builds what a pull leaves on this device, so repeated pulls of the same file compare
   * equal: each enabled category in the shape it is applied in (device-only options removed,
   * options merged over this device's own), or this device's copy when the Drive file lacks
   * the category or holds it in an unusable shape and the pull therefore skips it.
   * @param {Object} remoteEnvelope - The envelope read from Drive.
   * @param {Object} localEnvelope - This device's current envelope.
   * @param {Object} categoryFlags - This device's category flags.
   * @return {Object} The envelope describing this device after the pull.
   */
  function buildPulledLocalEnvelope(remoteEnvelope, localEnvelope, categoryFlags) {
    var remoteCategories = isObject(remoteEnvelope.categories) ? remoteEnvelope.categories : {};
    var localCategories = localEnvelope && isObject(localEnvelope.categories) ? localEnvelope.categories : {};
    var next = { categories: {}, exportedAt: remoteEnvelope.exportedAt, version: remoteEnvelope.version, writerId: remoteEnvelope.writerId };
    enabledCategoryList(categoryFlags).forEach(function(categoryId) {
      var remoteCategory = remoteCategories[categoryId];
      var localCategory = localCategories[categoryId];
      if (!isObject(remoteCategory) || !isApplicableCategoryData(categoryId, remoteCategory.data)) {
        if (localCategory) {
          next.categories[categoryId] = clone(localCategory);
        }
        return;
      }
      var data;
      if (categoryId === "options") {
        // Applying options merges them over this device's own, so keys the file lacks stay.
        data = Object.assign({}, clone(localCategory ? localCategory.data : {}), buildOptionsCategoryPayload(remoteCategory.data));
      } else if (categoryId === "aliases" || categoryId === "profiles") {
        data = categoryDataFromItemMap(categoryId, categoryItemMap(categoryId, remoteCategory.data));
      } else {
        data = clone(remoteCategory.data);
      }
      next.categories[categoryId] = { data: data, updatedAt: remoteCategory.updatedAt };
    });
    return next;
  }

  /**
   * Builds the per-category baseline map that a later three-way merge should compare against.
   * Used when a sync already uploaded its merge and then has to retry: the starting local
   * snapshot, not the pre-sync baseline, is the common ancestor of that upload and any edit
   * saved while the upload was in flight.
   * @param {Object|null|undefined} envelope - Envelope whose category data becomes the baseline.
   * @param {Object} categoryFlags - Flags identifying categories to include.
   * @return {Object} Baseline category data keyed by category id.
   */
  function baselineCategoriesFromEnvelope(envelope, categoryFlags) {
    var categories = envelope && isObject(envelope.categories) ? envelope.categories : {};
    var baseline = {};
    enabledCategoryList(categoryFlags).forEach(function(categoryId) {
      if (categoryId === "history") {
        return;
      }
      var category = categories[categoryId];
      if (isObject(category) && category.data !== undefined) {
        baseline[categoryId] = clone(category.data);
      }
    });
    return baseline;
  }

  /**
   * Records the applied envelope as the baseline for enabled sync categories.
   *
   * @param {Object} localMeta - Current Drive sync metadata.
   * @param {Object} envelope - Applied envelope containing category data and timestamps.
   * @param {Object} categoryFlags - Flags identifying the categories to update.
   * @return {Object} Updated metadata with category timestamps, baseline data, and envelope version.
   */
  function mergeEnvelopeAfterSync(localMeta, envelope, categoryFlags) {
    var meta = normalizeDriveMeta(localMeta);
    var mergedAt = meta.lastMergedAt;
    var timestamps = meta.categoryTimestamps;
    enabledCategoryList(categoryFlags).forEach(function(categoryId) {
      var remoteCategory = envelope.categories && envelope.categories[categoryId];
      // A category the applied envelope lacks (or holds in an unusable shape) was not
      // synced in this run, so its baseline and timestamps stay as they were.
      if (!isObject(remoteCategory) || !isApplicableCategoryData(categoryId, remoteCategory.data)) {
        return;
      }
      var remoteUpdatedAt = typeof remoteCategory.updatedAt === "number"
        ? remoteCategory.updatedAt
        : timestamps[categoryId] || nowMs();
      var localUpdatedAt = timestamps[categoryId] || remoteUpdatedAt;
      mergedAt[categoryId] = Math.max(localUpdatedAt, remoteUpdatedAt, mergedAt[categoryId] || 0);
      timestamps[categoryId] = mergedAt[categoryId];
      if (categoryId === "history") {
        // History merges without a baseline, so storing one would only cost local storage.
        delete meta.baselineCategories[categoryId];
      } else {
        meta.baselineCategories[categoryId] = clone(remoteCategory.data);
      }
    });
    meta.lastMergedAt = mergedAt;
    meta.categoryTimestamps = timestamps;
    meta.envelopeVersion = envelope && envelope.version || ENVELOPE_VERSION;
    return meta;
  }

  /**
   * Determines whether the manifest contains a configured OAuth client ID.
   * @param {Object} manifest - Extension manifest containing OAuth configuration.
   * @return {boolean} `true` if the OAuth client ID is present and not a placeholder, `false` otherwise.
   */
  function isOAuthConfigured(manifest) {
    var oauth = manifest && manifest.oauth2;
    if (!oauth || !oauth.client_id) {
      return false;
    }
    return oauth.client_id !== PLACEHOLDER_CLIENT_ID;
  }

  function isGoogleClientIdFormat(value) {
    return /^[0-9]+-[a-z0-9._-]+\.apps\.googleusercontent\.com$/i.test(String(value || ""));
  }

  function getDriveWebClientId() {
    var config = getDriveConfig();
    return String(config.driveWebClientId || "").trim();
  }

  function setWebClientId(clientId) {
    var config = getDriveConfig();
    config.driveWebClientId = String(clientId || "").trim();
  }

  function isDriveWebOAuthConfigured() {
    var clientId = getDriveWebClientId();
    return !!clientId && clientId !== PLACEHOLDER_WEB_CLIENT_ID && isGoogleClientIdFormat(clientId);
  }

  function isDriveAuthConfigured(manifest, authProvider) {
    if (authProvider === "web_fallback") {
      return isDriveWebOAuthConfigured();
    }
    if (authProvider === "chrome_identity") {
      return isOAuthConfigured(manifest);
    }
    throw new Error("Unsupported Drive authentication provider: " + authProvider);
  }

  async function detectBraveBrowser() {
    var nav = typeof navigator !== "undefined" ? navigator : root.navigator;
    if (!nav || !nav.brave || typeof nav.brave.isBrave !== "function") {
      return false;
    }
    try {
      return !!await nav.brave.isBrave();
    } catch (error) {
      return false;
    }
  }

  function normalizeDriveError(error, fallbackCode) {
    var source = error || {};
    var code = source.code || fallbackCode || "unknown";
    var message = source.userMessage || source.message || "Drive sync failed.";
    return {
      code: code,
      message: String(message || "Drive sync failed.")
    };
  }

  function createDriveError(code, userMessage, debugMessage) {
    var error = new Error(debugMessage || userMessage || "Drive sync failed.");
    error.code = code || "unknown";
    error.userMessage = userMessage || "Drive sync failed.";
    return error;
  }

  function storageLocalGet(key) {
    return new Promise(function(resolve) {
      if (!chrome.storage || !chrome.storage.local || typeof chrome.storage.local.get !== "function") {
        resolve({});
        return;
      }
      chrome.storage.local.get(key, function(result) {
        resolve(result || {});
      });
    });
  }

  function storageLocalSet(values) {
    return new Promise(function(resolve) {
      if (!chrome.storage || !chrome.storage.local || typeof chrome.storage.local.set !== "function") {
        resolve();
        return;
      }
      chrome.storage.local.set(values, function() {
        resolve();
      });
    });
  }

  function storageLocalRemove(key) {
    return new Promise(function(resolve) {
      if (!chrome.storage || !chrome.storage.local || typeof chrome.storage.local.remove !== "function") {
        resolve();
        return;
      }
      chrome.storage.local.remove(key, function() {
        resolve();
      });
    });
  }

  function isCustomUriSchemeOAuthError(error) {
    var message = String((error && (error.message || error.userMessage)) || "").toLowerCase();
    return error && error.code === "custom_uri_scheme" || message.indexOf("custom uri scheme") !== -1;
  }

  async function shouldPreferWebAuth() {
    if (isDriveWebAuthPreferred()) {
      return true;
    }
    return detectBraveBrowser();
  }

  function chromeIdentityGetToken(interactive) {
    return new Promise(function(resolve, reject) {
      if (!chrome.identity || typeof chrome.identity.getAuthToken !== "function") {
        reject(new Error("chrome.identity is not available."));
        return;
      }
      chrome.identity.getAuthToken({ interactive: !!interactive }, function(token) {
        if (chrome.runtime.lastError) {
          var rawMessage = String(chrome.runtime.lastError.message || "");
          var lower = rawMessage.toLowerCase();
          if (lower.indexOf("custom uri scheme") !== -1) {
            reject(createDriveError(
              "custom_uri_scheme",
              "Google sign-in needs the Brave-compatible web OAuth fallback.",
              rawMessage
            ));
            return;
          }
          if (
            lower.indexOf("invalid_client") !== -1
            || lower.indexOf("bad client id") !== -1
            || lower.indexOf("client id") !== -1
          ) {
            reject(createDriveError(
              "invalid_client_type",
              "OAuth client rejected. Drive sync requires a Chrome extension OAuth client (Desktop clients are not supported for extension sync).",
              rawMessage
            ));
            return;
          }
          reject(createDriveError(
            "auth",
            interactive
              ? "Google sign-in failed. Check account access and try again."
              : "Background sync needs interactive sign-in. Run Sync now once to authorize.",
            rawMessage
          ));
          return;
        }
        if (!token) {
          reject(createDriveError(
            "auth",
            "Google sign-in did not return an access token."
          ));
          return;
        }
        resolve(token);
      });
    });
  }

  function chromeIdentityRemoveCachedToken(token) {
    return new Promise(function(resolve) {
      if (!chrome.identity || typeof chrome.identity.removeCachedAuthToken !== "function") {
        resolve();
        return;
      }
      chrome.identity.removeCachedAuthToken({ token: token }, function() {
        resolve();
      });
    });
  }

  async function getFreshDriveWebToken(interactive) {
    if (!isDriveWebOAuthConfigured()) {
      throw createDriveError(
        "auth",
        "Brave fallback not configured. Add a Web OAuth client ID for Drive sync."
      );
    }
    if (!interactive) {
      throw createDriveError(
        "auth",
        "Background sync needs interactive sign-in. Run Sync now once to authorize."
      );
    }
    if (!chrome.identity || typeof chrome.identity.getRedirectURL !== "function") {
      throw createDriveError("auth", "Brave-compatible Google sign-in is not available in this browser.");
    }

    var state = "drive_" + nowMs() + "_" + Math.random().toString(36).slice(2);
    var authUrl = buildDriveWebAuthUrl(state);
    var redirectUrl = await launchDriveWebAuthFlow(authUrl, interactive);
    var parsed = parseDriveWebAuthRedirect(redirectUrl, state);
    await writeCachedDriveWebToken(parsed.accessToken, parsed.expiresIn);
    return {
      authProvider: "web_fallback",
      token: parsed.accessToken
    };
  }

  async function readCachedDriveWebToken() {
    var result = await storageLocalGet(DRIVE_WEB_AUTH_CACHE_KEY);
    var cached = result && result[DRIVE_WEB_AUTH_CACHE_KEY];
    if (!cached || !cached.accessToken || typeof cached.expiresAt !== "number") {
      return null;
    }
    if (cached.expiresAt <= nowMs() + DRIVE_WEB_AUTH_EXPIRY_SKEW_MS) {
      await storageLocalRemove(DRIVE_WEB_AUTH_CACHE_KEY);
      return null;
    }
    return cached;
  }

  async function writeCachedDriveWebToken(accessToken, expiresInSeconds) {
    var ttlMs = Math.max(60, Number(expiresInSeconds) || 3600) * 1000;
    await storageLocalSet((function() {
      var payload = {};
      payload[DRIVE_WEB_AUTH_CACHE_KEY] = {
        accessToken: accessToken,
        expiresAt: nowMs() + ttlMs
      };
      return payload;
    })());
  }

  function buildDriveWebAuthUrl(state) {
    var redirectUri = chrome.identity.getRedirectURL(DRIVE_WEB_AUTH_PATH);
    var params = new URLSearchParams({
      client_id: getDriveWebClientId(),
      include_granted_scopes: "true",
      redirect_uri: redirectUri,
      response_type: "token",
      scope: DRIVE_SCOPE,
      state: state
    });
    return GOOGLE_OAUTH_AUTH_URL + "?" + params.toString();
  }

  function parseDriveWebAuthRedirect(redirectUrl, expectedState) {
    var parsed = new URL(redirectUrl);
    var hashParams = new URLSearchParams(String(parsed.hash || "").replace(/^#/, ""));
    var queryParams = parsed.searchParams;
    var state = hashParams.get("state") || queryParams.get("state") || "";
    if (state !== expectedState) {
      throw createDriveError("auth", "Google sign-in returned an invalid OAuth state.");
    }
    var error = hashParams.get("error") || queryParams.get("error") || "";
    if (error) {
      throw createDriveError("auth", "Google sign-in failed. Check account access and try again.", error);
    }
    var accessToken = hashParams.get("access_token") || queryParams.get("access_token") || "";
    if (!accessToken) {
      throw createDriveError("auth", "Google sign-in did not return an access token.");
    }
    return {
      accessToken: accessToken,
      expiresIn: Number(hashParams.get("expires_in") || queryParams.get("expires_in") || 3600)
    };
  }

  function launchDriveWebAuthFlow(authUrl, interactive) {
    return new Promise(function(resolve, reject) {
      if (!chrome.identity || typeof chrome.identity.launchWebAuthFlow !== "function") {
        reject(createDriveError("auth", "Brave-compatible Google sign-in is not available in this browser."));
        return;
      }
      chrome.identity.launchWebAuthFlow({
        interactive: !!interactive,
        url: authUrl
      }, function(redirectUrl) {
        if (chrome.runtime.lastError) {
          reject(createDriveError(
            "auth",
            interactive
              ? "Google sign-in failed. Check account access and try again."
              : "Background sync needs interactive sign-in. Run Sync now once to authorize.",
            chrome.runtime.lastError.message
          ));
          return;
        }
        if (!redirectUrl) {
          reject(createDriveError("auth", "Google sign-in did not complete."));
          return;
        }
        resolve(redirectUrl);
      });
    });
  }

  async function acquireDriveWebToken(interactive) {
    var cached = await readCachedDriveWebToken();
    if (cached) {
      return {
        authProvider: "web_fallback",
        token: cached.accessToken
      };
    }
    return getFreshDriveWebToken(interactive);
  }

  async function acquireDriveToken(interactive) {
    var preferWebAuth = await shouldPreferWebAuth();
    if (preferWebAuth) {
      if (isDriveWebOAuthConfigured()) {
        return acquireDriveWebToken(interactive);
      }
      if (interactive) {
        throw createDriveError(
          "auth",
          "Brave requires a Web OAuth client ID for Drive sync. Configure it in Dashboard → Sync Status → Drive OAuth Configuration."
        );
      }
      try {
        return {
          authProvider: "chrome_identity",
          token: await chromeIdentityGetToken(false)
        };
      } catch (chromeErr) {
        if (isCustomUriSchemeOAuthError(chromeErr)) {
          throw createDriveError(
            "auth",
            "Brave requires a Web OAuth client ID for Drive sync. Configure it in Dashboard → Sync Status → Drive OAuth Configuration."
          );
        }
        throw chromeErr;
      }
    }
    try {
      return {
        authProvider: "chrome_identity",
        token: await chromeIdentityGetToken(interactive)
      };
    } catch (error) {
      if (!isCustomUriSchemeOAuthError(error)) {
        throw error;
      }
      return acquireDriveWebToken(interactive);
    }
  }

  function normalizeTokenResult(value) {
    if (value && typeof value === "object") {
      return {
        authProvider: value.authProvider || "chrome_identity",
        token: value.token || value.accessToken || ""
      };
    }
    return {
      authProvider: "chrome_identity",
      token: value || ""
    };
  }

  async function clearDriveAuthToken(token) {
    await chromeIdentityRemoveCachedToken(token);
    await storageLocalRemove(DRIVE_WEB_AUTH_CACHE_KEY);
  }

  function parseRetryAfterMs(value) {
    var normalized = String(value || "").trim();
    if (!normalized) {
      return 0;
    }
    var seconds = Number(normalized);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.round(seconds * 1000);
    }
    var retryAt = Date.parse(normalized);
    return Number.isFinite(retryAt) ? Math.max(0, retryAt - nowMs()) : 0;
  }

  function logDriveRetry(operation, attempt, delayMs, error) {
    var payload = {
      attempt: attempt,
      delayMs: delayMs,
      errorCode: error && error.code ? error.code : "network",
      httpStatus: error && typeof error.httpStatus === "number" ? error.httpStatus : null,
      operation: operation || "drive_request"
    };
    if (root.ExtensityLogger && typeof root.ExtensityLogger.warn === "function") {
      root.ExtensityLogger.warn("drive_api_retry", payload);
      return;
    }
    if (typeof console !== "undefined" && typeof console.warn === "function") {
      console.warn("drive_api_retry", payload);
    }
  }

  async function driveApiRequest(token, path, options) {
    var config = options || {};
    var headers = Object.assign({
      Authorization: "Bearer " + token
    }, config.headers || {});
    var AbortControllerClass = root.AbortController
      || (typeof AbortController !== "undefined" ? AbortController : null);
    var controller = AbortControllerClass ? new AbortControllerClass() : null;
    var timeoutMs = typeof config.timeoutMs === "number" ? config.timeoutMs : DRIVE_REQUEST_TIMEOUT_MS;
    var timeoutId = controller ? setTimeout(function() {
      controller.abort();
    }, timeoutMs) : null;
    var response;
    try {
      response = await fetch("https://www.googleapis.com" + path, {
        body: config.body,
        headers: headers,
        method: config.method || "GET",
        signal: controller ? controller.signal : undefined
      });
    } catch (error) {
      if (controller && controller.signal.aborted) {
        var timeoutError = createDriveError(
          "timeout",
          "Google Drive request timed out. Try again.",
          "Google Drive request timed out after " + timeoutMs + " ms."
        );
        timeoutError.name = "DriveTimeoutError";
        throw timeoutError;
      }
      throw error;
    } finally {
      if (timeoutId !== null) {
        clearTimeout(timeoutId);
      }
    }

    if (response.status === 401) {
      var authError = createDriveError(
        "auth",
        "Google authorization expired. Run Sync now to sign in again.",
        "Google Drive authorization expired."
      );
      authError.httpStatus = 401;
      throw authError;
    }

    if (!response.ok) {
      var errorText = await response.text();
      var httpStatus = response.status;
      var apiError = createDriveError(
        httpStatus === 404 ? "not_found" : "drive_api",
        httpStatus >= 500
          ? "Google Drive service is temporarily unavailable."
          : "Google Drive request failed. Check OAuth client setup and try again.",
        "Drive API error (" + httpStatus + "): " + errorText
      );
      apiError.httpStatus = httpStatus;
      apiError.retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
      throw apiError;
    }

    if (config.responseType === "text") {
      return response.text();
    }
    if (config.responseType === "blob") {
      return response.blob();
    }
    if (response.status === 204) {
      return null;
    }
    var contentType = response.headers.get("content-type") || "";
    if (contentType.indexOf("application/json") === -1) {
      return response.text();
    }
    try {
      return await response.json();
    } catch (error) {
      if (!error || error.name !== "SyntaxError") {
        throw error;
      }
      throw createDriveError(
        "incomplete_response",
        "Google Drive sent an incomplete response. Try again.",
        "Google Drive returned invalid JSON: " + error.message
      );
    }
  }

  /**
   * Determines whether a Drive error is eligible for retry.
   * @param {Error|Object} error - The error to classify.
   * @return {boolean} `true` if the error has a retryable HTTP status or represents a network, timeout or cut-off response failure, `false` otherwise.
   */
  function isRetryableDriveError(error) {
    var httpStatus = error && typeof error.httpStatus === "number" ? error.httpStatus : 0;
    return DRIVE_RETRYABLE_HTTP_STATUSES.indexOf(httpStatus) !== -1
      || error instanceof TypeError
      || (error && (error.name === "TypeError" || error.code === "timeout" || error.code === "incomplete_response"));
  }

  /**
   * Executes a Google Drive request with automatic token refresh and retry handling.
   * @param {string} token - The initial authentication token.
   * @param {string} path - The Drive API request path.
   * @param {Object} [options] - Request and retry configuration.
   * @param {string} [options.operation] - Operation name used for retry reporting.
   * @param {boolean} [options.interactive] - Whether token refresh may prompt for authentication.
   * @param {Function} [options.getFreshToken] - Callback that obtains a refreshed token.
   * @param {Function} [options.onTokenRefresh] - Callback invoked after the token is refreshed.
   * @param {Function} [options.sleep] - Callback used to delay retry attempts.
   * @return {*} The Drive API response.
   * @throws {Error} The request error when authentication refresh or retries cannot recover it.
   */
  async function retryDriveApiRequest(token, path, options) {
    var config = options || {};
    var currentToken = token;
    var attempt = 0;
    var tokenRefreshed = false;
    var operation = config.operation || "drive_request";

    while (attempt < DRIVE_MAX_RETRIES) {
      try {
        return await driveApiRequest(currentToken, path, config);
      } catch (error) {
        var isAuthError = error && error.code === "auth";
        var canRetry = attempt < DRIVE_MAX_RETRIES - 1;

        if (isAuthError && canRetry && !tokenRefreshed) {
          await clearDriveAuthToken(currentToken);
          var nextTokenResult = typeof config.getFreshToken === "function"
            ? normalizeTokenResult(await config.getFreshToken())
            : normalizeTokenResult(await chromeIdentityGetToken(!!config.interactive));
          currentToken = nextTokenResult.token;
          tokenRefreshed = true;
          if (typeof config.onTokenRefresh === "function") {
            config.onTokenRefresh(currentToken, nextTokenResult.authProvider);
          }
          // The one-shot token refresh does not consume a retry attempt: `tokenRefreshed`
          // already prevents a second refresh, and charging it here left only one attempt
          // for the transient failures the retry budget exists for.
          continue;
        }

        if (isRetryableDriveError(error) && canRetry) {
          var exponentialDelay = DRIVE_RETRY_BASE_DELAY_MS * Math.pow(2, attempt);
          var delayMs = Math.max(exponentialDelay, Number(error.retryAfterMs) || 0);
          logDriveRetry(operation, attempt + 1, delayMs, error);
          if (typeof config.sleep === "function") {
            await config.sleep(delayMs);
          } else {
            await sleep(delayMs);
          }
          attempt += 1;
          continue;
        }

        if (isRetryableDriveError(error) && !canRetry) {
          error.message = String(error.message || "Google Drive request failed.")
            + " Failed after " + DRIVE_MAX_RETRIES + " attempts.";
        }

        throw error;
      }
    }

    throw createDriveError("sync_failed", "Google Drive request failed.");
  }

  /**
   * Selects the newest matching Drive sync file and reports duplicate candidates.
   * @param {Array<Object>} files - Drive file metadata candidates.
   * @return {Object|null} The newest matching file with its duplicate count, or `null` if no match exists.
   */
  function selectNewestDriveFile(files) {
    var matches = (Array.isArray(files) ? files : []).filter(function(file) {
      return file && file.name === DRIVE_FILE_NAME && file.id;
    }).slice();
    matches.sort(function(left, right) {
      var modifiedOrder = String(right.modifiedTime || "").localeCompare(String(left.modifiedTime || ""));
      if (modifiedOrder !== 0) {
        return modifiedOrder;
      }
      return String(left.id).localeCompare(String(right.id));
    });
    if (!matches.length) {
      return null;
    }
    return Object.assign({}, matches[0], {
      duplicateCount: Math.max(0, matches.length - 1)
    });
  }

  /**
   * Finds the newest Extensity sync file in the Drive app data folder.
   * @param {Function} requestDriveApi - Performs an authenticated Drive API request.
   * @return {Object|null} The newest matching file, including older matching files in `duplicates`, or `null` when no matching file exists.
   */
  async function findDriveFile(requestDriveApi) {
    var query = "name='" + DRIVE_FILE_NAME.replace(/'/g, "\\'") + "' and trashed=false";
    var result = await requestDriveApi(
      "/drive/v3/files?spaces=appDataFolder&pageSize=100&orderBy=modifiedTime%20desc&fields=files(id,name,modifiedTime,size,version)&q=" + encodeURIComponent(query),
      { operation: "find_sync_file" }
    );
    var files = result && Array.isArray(result.files) ? result.files : [];
    var selected = selectNewestDriveFile(files);
    if (selected) {
      selected.duplicates = files.filter(function(file) {
        return file && file.id && file.id !== selected.id && file.name === DRIVE_FILE_NAME;
      });
    }
    return selected;
  }

  /**
   * Retrieves metadata for a Drive sync file.
   * @param {string} fileId - The Drive file identifier.
   * @returns {Object|null} The file metadata, or `null` when no file ID is provided.
   */
  async function getDriveFileMetadata(requestDriveApi, fileId) {
    if (!fileId) {
      return null;
    }
    return requestDriveApi(
      "/drive/v3/files/" + encodeURIComponent(fileId) + "?fields=id,name,modifiedTime,size,version",
      { operation: "get_sync_file_metadata" }
    );
  }

  /**
   * Permanently deletes a file from the Drive app data folder, acquiring its own token.
   * Used to let the user remove duplicate sync files directly from the extension UI,
   * since the app data folder is not browsable in the normal Google Drive web interface.
   * @param {string} fileId - The Drive file identifier to delete.
   * @param {Object} [options] - Deletion configuration.
   * @param {boolean} [options.interactive=true] - Whether interactive sign-in is allowed.
   * @return {Object} `{ deleted: true, fileId }` on success.
   * @throws {Error} A Drive error (e.g. `not_configured`, `auth`, `not_found`) if the delete fails.
   */
  async function deleteDriveFile(fileId, options) {
    var config = options || {};
    if (!fileId) {
      throw createDriveError("invalid_request", "A Drive file ID is required to delete a sync file.");
    }
    var manifest = chrome.runtime.getManifest();
    var preferredAuthProvider = await shouldPreferWebAuth() ? "web_fallback" : "chrome_identity";
    if (!isDriveAuthConfigured(manifest, preferredAuthProvider)) {
      throw createDriveError(
        "not_configured",
        preferredAuthProvider === "web_fallback"
          ? "Drive sync is not configured. Add the Brave Web OAuth client ID in Dashboard → Sync Status."
          : "Drive sync is not configured for this build."
      );
    }
    var interactive = config.interactive !== false;
    var tokenResult = await acquireDriveToken(interactive);
    var token = tokenResult.token;
    await retryDriveApiRequest(token, "/drive/v3/files/" + encodeURIComponent(fileId), {
      interactive: interactive,
      method: "DELETE",
      operation: "delete_sync_file",
      getFreshToken: function() {
        return acquireDriveToken(interactive);
      },
      onTokenRefresh: function(nextToken) {
        token = nextToken;
      }
    });
    return { deleted: true, fileId: fileId };
  }

  /**
   * Downloads and parses a Drive sync file.
   * @param {string} fileId - The Drive file identifier.
   * @return {Object|null} The parsed file contents, or `null` if the file is empty.
   * @throws {Error} If the file contents are still not valid JSON after a second download.
   */
  async function downloadDriveFile(requestDriveApi, fileId) {
    // A download that was cut off is fine the second time. A damaged file is not.
    for (var attempt = 0; attempt < 2; attempt += 1) {
      var raw = await requestDriveApi(
        "/drive/v3/files/" + encodeURIComponent(fileId) + "?alt=media",
        { operation: "download_sync_file", responseType: "text" }
      );
      if (!raw) {
        return null;
      }
      try {
        return JSON.parse(raw);
      } catch (error) {
        continue;
      }
    }
    throw createDriveError(
      "remote_file_unreadable",
      "The Drive sync file is incomplete or damaged and could not be read. Try again.",
      "Drive sync file is not valid JSON."
    );
  }

  /**
   * Creates the sync file in Google Drive's app data folder, safely reusing a matching file after a creation conflict.
   * @param {Function} requestDriveApi - Function used to make authenticated Drive API requests.
   * @param {string} content - JSON content to store in the sync file.
   * @returns {string} The created or safely reused Drive file ID.
   */
  async function createDriveFile(requestDriveApi, content) {
    var generated = await requestDriveApi(
      "/drive/v3/files/generateIds?count=1&space=appDataFolder&fields=ids",
      { operation: "generate_sync_file_id" }
    );
    var generatedId = generated && Array.isArray(generated.ids) ? generated.ids[0] : "";
    if (!generatedId) {
      throw createDriveError(
        "drive_api",
        "Google Drive did not provide an ID for the sync file."
      );
    }
    var metadata = {
      id: generatedId,
      mimeType: "application/json",
      name: DRIVE_FILE_NAME,
      parents: ["appDataFolder"]
    };
    var boundary = "extensity_drive_" + nowMs();
    var body =
      "--" + boundary + "\r\n" +
      "Content-Type: application/json; charset=UTF-8\r\n\r\n" +
      JSON.stringify(metadata) + "\r\n" +
      "--" + boundary + "\r\n" +
      "Content-Type: application/json\r\n\r\n" +
      content + "\r\n" +
      "--" + boundary + "--";

    try {
      var created = await requestDriveApi("/upload/drive/v3/files?uploadType=multipart&fields=id", {
        body: body,
        headers: {
          "Content-Type": "multipart/related; boundary=" + boundary
        },
        method: "POST",
        operation: "create_sync_file"
      });
      return created && created.id ? created.id : generatedId;
    } catch (error) {
      if (!error || error.httpStatus !== 409) {
        throw error;
      }
      var existing = await downloadDriveFile(requestDriveApi, generatedId);
      var expected;
      try {
        expected = JSON.parse(content);
      } catch (parseError) {
        throw createDriveError("drive_create_conflict", "Drive sync file creation conflicted with different content.");
      }
      if (dataEqual(existing, expected)) {
        return generatedId;
      }
      throw createDriveError(
        "drive_create_conflict",
        "Drive sync file creation conflicted with different content. No duplicate was created."
      );
    }
  }

  /**
   * Replaces the contents of an existing Drive sync file.
   * @param {string} fileId - The Drive file identifier.
   * @param {string} content - The serialized JSON content to upload.
   * @return {Object} The updated file metadata, including its identifier, modification time, size, and version.
   */
  async function updateDriveFile(requestDriveApi, fileId, content) {
    return requestDriveApi(
      "/upload/drive/v3/files/" + encodeURIComponent(fileId) + "?uploadType=media&fields=id,modifiedTime,size,version",
      {
        body: content,
        headers: {
          "Content-Type": "application/json"
        },
        method: "PATCH",
        operation: "update_sync_file"
      }
    );
  }

  /**
   * Reads a remote Drive sync envelope and its associated file metadata.
   * @param {Function} requestDriveApi - Function used to make Drive API requests.
   * @param {string} fileId - ID of the Drive file to read.
   * @return {{envelope: Object|null, file: Object|null}} The envelope and file metadata, or null values when the file is missing or cannot be found.
   */
  async function readRemoteEnvelope(requestDriveApi, fileId) {
    if (!fileId) {
      return { envelope: null, file: null };
    }
    try {
      var file = await getDriveFileMetadata(requestDriveApi, fileId);
      return {
        envelope: await downloadDriveFile(requestDriveApi, fileId),
        file: file || { id: fileId }
      };
    } catch (error) {
      if (error.code === "not_found") {
        return { envelope: null, file: null };
      }
      throw error;
    }
  }

  /**
   * Stores a sync envelope in Drive, updating the specified file or creating a new one.
   * @param {Function} requestDriveApi - Drive API request function.
   * @param {string|null} fileId - Existing Drive file ID, or `null` to create a file.
   * @param {Object} envelope - Envelope to serialize and store.
   * @return {Object} Metadata for the written file, including its ID.
   */
  async function writeRemoteEnvelope(requestDriveApi, fileId, envelope) {
    var serialized = JSON.stringify(envelope);
    if (fileId) {
      return await updateDriveFile(requestDriveApi, fileId, serialized) || { id: fileId };
    }
    var createdId = await createDriveFile(requestDriveApi, serialized);
    return await getDriveFileMetadata(requestDriveApi, createdId) || { id: createdId };
  }

  /**
   * Writes an envelope to Drive only when the existing file version is unchanged, then verifies the stored content.
   * @param {Function} requestDriveApi - Function used to make authenticated Drive API requests.
   * @param {Object|null} file - Existing Drive file metadata, if available.
   * @param {Object} envelope - Envelope to write.
   * @returns {Object} Metadata for the verified Drive file.
   */
  async function writeRemoteEnvelopeVerified(requestDriveApi, file, envelope) {
    var expectedVersion = file && file.version || null;
    if (file && file.id && expectedVersion != null) {
      var current = await getDriveFileMetadata(requestDriveApi, file.id);
      if (current && String(current.version) !== String(expectedVersion)) {
        throw createDriveError(
          "drive_concurrent_update",
          "The Drive backup changed while synchronization was running. Please retry."
        );
      }
    }
    var written = await writeRemoteEnvelope(requestDriveApi, file && file.id, envelope);
    var verified = await downloadDriveFile(requestDriveApi, written.id);
    if (!dataEqual(verified, envelope)) {
      throw createDriveError(
        "drive_verification_failed",
        "Drive wrote different data than expected. The recovery journal was retained."
      );
    }
    return written;
  }

  /**
   * Creates a sync result with a status and creation timestamp.
   * @param {string} status - The sync operation status.
   * @param {Object} [details] - Additional result properties to include.
   * @return {Object} The sync result containing the status, timestamp, and additional details.
   */
  function buildSyncResult(status, details) {
    return Object.assign({
      status: status,
      at: nowMs()
    }, details || {});
  }

  /**
   * Tests Drive authentication, connectivity, sync-file access, and optional conflict detection.
   * @param {Object} [options] - Test configuration.
   * @param {Function} [options.loadContext] - Loads local sync context for dry-run conflict detection.
   * @param {Function} [options.sleep] - Delays retry attempts.
   * @return {Object} A report containing the overall success state, timestamp, and per-step results.
   */
  async function testDriveConnection(options) {
    var config = options || {};
    var report = {
      success: false,
      timestamp: new Date().toISOString(),
      steps: []
    };
    var token = null;
    var authProvider = null;
    var fileId = null;
    var remoteEnvelope = null;

    function step(name, status, detail) {
      report.steps.push({ name: name, status: status, detail: detail || null });
    }

    var manifest = chrome.runtime.getManifest();
    var preferredAuthProvider = await shouldPreferWebAuth() ? "web_fallback" : "chrome_identity";
    if (!isDriveAuthConfigured(manifest, preferredAuthProvider)) {
      step(
        "oauth_config",
        "fail",
        preferredAuthProvider === "web_fallback"
          ? "No valid Brave Web OAuth client ID is configured."
          : "No valid OAuth client ID in manifest.json. Drive sync is not configured."
      );
      return report;
    }
    step(
      "oauth_config",
      "ok",
      preferredAuthProvider === "web_fallback"
        ? "Brave Web OAuth client ID is configured."
        : "OAuth client ID: " + (manifest.oauth2 && manifest.oauth2.client_id || "")
    );

    var env;
    try {
      env = await getExtensionEnvironment();
      step("environment", "ok", "Extension ID: " + env.extensionId + " (" + env.installType + ")");
    } catch (envError) {
      step("environment", "warn", "Could not read extension environment: " + (envError.message || "unknown"));
      env = { extensionId: "", installType: "unknown" };
    }

    if (isDriveWebOAuthConfigured()) {
      step("web_fallback", "ok", "Web OAuth fallback is configured (Brave-compatible).");
    } else {
      step("web_fallback", "info", "Web OAuth fallback not configured. Chrome-only sync active.");
    }

    try {
      var tokenResult = await acquireDriveToken(true);
      token = tokenResult.token;
      authProvider = tokenResult.authProvider;
      step("auth", "ok", "Token acquired via " + authProvider + ".");
    } catch (authError) {
      step("auth", "fail", authError.userMessage || authError.message || "Authentication failed.");
      return report;
    }

    function requestTestDriveApi(path, requestOptions) {
      return retryDriveApiRequest(token, path, Object.assign({}, requestOptions || {}, {
        getFreshToken: function() {
          return acquireDriveToken(true);
        },
        interactive: true,
        onTokenRefresh: function(nextToken, nextAuthProvider) {
          token = nextToken;
          authProvider = nextAuthProvider || authProvider;
        },
        sleep: config.sleep
      }));
    }

    try {
      var listResult = await requestTestDriveApi(
        "/drive/v3/files?spaces=appDataFolder&fields=files(id,name,size,modifiedTime)&pageSize=100",
        { operation: "test_connection_list" }
      );
      var files = listResult && Array.isArray(listResult.files) ? listResult.files : [];
      step("drive_list", "ok", "Drive appDataFolder reachable. " + files.length + " file(s) found.");

      var syncEntry = selectNewestDriveFile(files);
      if (syncEntry) {
        fileId = syncEntry.id;
        var sizeKb = syncEntry.size
          ? (Math.round(Number(syncEntry.size) / 102.4) / 10) + " KB"
          : "unknown size";
        step(
          "sync_file",
          "ok",
          "Sync file found. ID: " + fileId
            + ". Size: " + sizeKb
            + ". Modified: " + (syncEntry.modifiedTime || "unknown")
            + ". Duplicate count: " + syncEntry.duplicateCount + "."
        );
      } else {
        step("sync_file", "info", "Sync file not found. First sync will create it.");
      }
    } catch (listError) {
      step("drive_list", "fail", listError.userMessage || listError.message || "Failed to list Drive files.");
      return report;
    }

    if (fileId) {
      try {
        remoteEnvelope = await downloadDriveFile(requestTestDriveApi, fileId);
        if (remoteEnvelope) {
          var cats = remoteEnvelope.categories ? Object.keys(remoteEnvelope.categories) : [];
          step("dry_run_read", "ok", "Remote envelope parsed. Categories: " + (cats.join(", ") || "none") + ". Version: " + (remoteEnvelope.version || "unknown") + ".");
        } else {
          step("dry_run_read", "warn", "Remote sync file exists but could not be parsed.");
        }
      } catch (readError) {
        step("dry_run_read", "warn", "Could not read remote sync file: " + (readError.userMessage || readError.message || "read failed") + ".");
      }
    } else {
      step("dry_run_read", "skip", "Skipped — no remote sync file exists yet.");
    }

    if (typeof config.loadContext === "function") {
      try {
        var context = await config.loadContext();
        var contextOptions = context.options || {};
        var categoryFlags = normalizeCategoryFlags(contextOptions.driveSyncCategories);
        var localMeta = normalizeDriveMeta(context.localState && context.localState.driveSyncMeta);
        if (remoteEnvelope) {
          // Same item-level comparison a real sync makes, including its baseline rule.
          var conflicts = buildThreeWayEnvelope(
            buildEnvelope(context, categoryFlags, contextOptions.syncWriterId || ""),
            remoteEnvelope,
            fileId === localMeta.fileId ? localMeta.baselineCategories : {},
            categoryFlags,
            null,
            contextOptions.syncWriterId || "",
            contextOptions.driveSyncDeletionPolicy
          ).conflicts;
          if (conflicts.length === 0) {
            step("dry_run_conflicts", "ok", "No conflicts detected. Local and remote are in sync.");
          } else {
            var labels = conflicts.map(function(c) { return c.label; }).join(", ");
            step("dry_run_conflicts", "warn", "Conflicts in: " + labels + ". A real sync would prompt for resolution.");
          }
        } else {
          step("dry_run_conflicts", "info", "No remote data to compare. First sync will push local data.");
        }
      } catch (dryRunError) {
        step("dry_run_conflicts", "warn", "Dry-run comparison failed: " + (dryRunError.message || "unknown error") + ".");
      }
    }

    report.success = !report.steps.some(function(s) { return s.status === "fail"; });

    if (root.ExtensityLogger) {
      var anyFail = !report.success;
      var anyWarn = report.steps.some(function(s) { return s.status === "warn"; });
      var summary = "Drive connection test complete. Steps: " + report.steps.length + ". Auth: " + (authProvider || "none") + ".";
      if (anyFail) {
        root.ExtensityLogger.error(summary);
      } else if (anyWarn) {
        root.ExtensityLogger.warn(summary);
      } else {
        root.ExtensityLogger.info(summary);
      }
    }

    return report;
  }

  /**
   * Synchronize configured extension data with its Google Drive app data file.
   * Supports pull, push, and bidirectional merge flows with conflict detection, previews, failsafe checks, backups, and transaction tracking.
   * @param {Object} [options] - Synchronization settings, including required `loadContext`, `savePatches`, `saveDriveMeta`, and `saveSyncOptions` callbacks and optional conflict, backup, transaction, audit, and `runExclusive` callbacks.
   * @return {Object} The synchronization status, changes, conflicts, and associated Drive file ID.
   * @throws {Error} If Drive authentication or configuration is invalid, required callbacks are missing, or synchronization fails.
   */
  async function runSyncDrive(options) {
    var config = options || {};
    var manifest = chrome.runtime.getManifest();
    var preferredAuthProvider = await shouldPreferWebAuth() ? "web_fallback" : "chrome_identity";
    if (!isDriveAuthConfigured(manifest, preferredAuthProvider)) {
      throw createDriveError(
        "not_configured",
        preferredAuthProvider === "web_fallback"
          ? "Drive sync is not configured. Add the Brave Web OAuth client ID in Dashboard → Sync Status."
          : "Drive sync is not configured for this build. Add a Chrome extension OAuth client ID to manifest.json (see docs/google-drive-sync.md)."
      );
    }
    if (
      preferredAuthProvider === "chrome_identity"
      && !isGoogleClientIdFormat(manifest.oauth2 && manifest.oauth2.client_id)
    ) {
      throw createDriveError(
        "invalid_client_id",
        "oauth2.client_id in manifest.json is not a valid Google OAuth client ID."
      );
    }

    var loadContext = config.loadContext;
    var savePatches = config.savePatches;
    var saveDriveMeta = config.saveDriveMeta;
    var saveSyncOptions = config.saveSyncOptions;
    var saveBackup = config.saveBackup;
    var savePendingConflict = config.savePendingConflict;
    var saveTransaction = config.saveTransaction;
    var clearTransaction = config.clearTransaction;
    var appendAudit = config.appendAudit;
    var runExclusive = config.runExclusive || function(operation) { return operation(); };
    if (
      typeof loadContext !== "function"
      || typeof savePatches !== "function"
      || typeof saveDriveMeta !== "function"
      || typeof saveSyncOptions !== "function"
    ) {
      throw new Error("Drive sync requires loadContext, savePatches, saveDriveMeta, and saveSyncOptions callbacks.");
    }

    var context = await loadContext();
    var syncOptions = context.options || {};
    var categoryFlags = normalizeCategoryFlags(syncOptions.driveSyncCategories);
    var direction = config.direction || "sync";
    var resolution = config.resolution || null;
    var trigger = config.trigger || (config.interactive === false ? "automatic" : "manual");
    var interactive = config.interactive !== false && (config.interactive === true || direction !== "auto");

    if (resolution === "cancel") {
      if (typeof savePendingConflict === "function") {
        await savePendingConflict(null);
      }
      if (typeof appendAudit === "function") {
        await appendAudit({ direction: direction, status: "cancelled", trigger: trigger });
      }
      return buildSyncResult("cancelled", { pendingConflict: null });
    }

    var token = (await acquireDriveToken(interactive)).token;

    /**
     * Executes a Drive API request with retries and automatic token refresh.
     * @param {string} path - The Drive API request path.
     * @param {Object} [requestOptions] - Request options for the API call.
     * @return {*} The Drive API response.
     */
    function requestDriveApi(path, requestOptions) {
      return retryDriveApiRequest(token, path, Object.assign({}, requestOptions || {}, {
        interactive: interactive,
        getFreshToken: function() {
          return acquireDriveToken(interactive);
        },
        onTokenRefresh: function(nextToken) {
          token = nextToken;
        }
      }));
    }

    var journalOpen = false;
    var localWriteStarted = false;
    var remoteWriteVerified = false;
    var resultEnvelope = null;
    var localEnvelope = null;

    /**
     * Stops the run when local data changed after it was read, so that writing the merge
     * result cannot overwrite the newer edit.
     * @param {string} expectedFingerprint - Fingerprint of the local envelope the run started from.
     * @throws {Error} With code `drive_concurrent_update` when the local data changed.
     */
    async function assertLocalUnchanged(expectedFingerprint) {
      var latest = await loadContext();
      var latestOptions = latest.options || {};
      var latestEnvelope = buildEnvelope(
        latest,
        normalizeCategoryFlags(latestOptions.driveSyncCategories),
        latestOptions.syncWriterId || ""
      );
      if (envelopeFingerprint(latestEnvelope) !== expectedFingerprint) {
        throw createDriveError(
          "drive_concurrent_update",
          "Local data changed while synchronization was running. Please retry."
        );
      }
    }

    try {
      var driveMeta = normalizeDriveMeta(context.localState.driveSyncMeta);
      var discoveredFile = await findDriveFile(requestDriveApi);
      var selectedFileId = config.selectedFileId || driveMeta.fileId || discoveredFile && discoveredFile.id;
      localEnvelope = buildEnvelope(context, categoryFlags, syncOptions.syncWriterId || "");

      if (
        discoveredFile
        && Array.isArray(discoveredFile.duplicates)
        && discoveredFile.duplicates.length
        && !config.selectedFileId
      ) {
        if (resolution === "keep_local" || resolution === "keep_remote") {
          throw createDriveError(
            "unsupported_resolution",
            "Multiple Google Drive sync files were found. Remove the extra file(s) before choosing a side."
          );
        }
        var duplicateCandidates = [discoveredFile].concat(discoveredFile.duplicates).map(function(file) {
          return {
            id: file.id,
            modifiedTime: file.modifiedTime || null,
            name: file.name || DRIVE_FILE_NAME,
            size: file.size || null,
            version: file.version || null
          };
        });
        var duplicatePending = buildPendingConflict(
          [],
          discoveredFile,
          localEnvelope,
          "duplicate_remote_files",
          trigger,
          { duplicateFiles: duplicateCandidates }
        );
        if (typeof savePendingConflict === "function") {
          await savePendingConflict(duplicatePending);
        }
        return buildSyncResult("conflict", {
          duplicateFiles: duplicateCandidates,
          pendingConflict: duplicatePending,
          reason: "duplicate_remote_files"
        });
      }

      var lastSyncedFileId = driveMeta.fileId;
      driveMeta.fileId = selectedFileId || null;
      var remoteRead = await readRemoteEnvelope(requestDriveApi, selectedFileId);
      if (!remoteRead.file && discoveredFile && discoveredFile.id && discoveredFile.id !== selectedFileId) {
        // The remembered file is gone but another sync file exists: merge with that file
        // instead of treating Drive as empty and overwriting it.
        remoteRead = await readRemoteEnvelope(requestDriveApi, discoveredFile.id);
      }
      var remoteEnvelope = remoteRead.envelope;
      var remoteFile = remoteRead.file || discoveredFile;
      if (remoteRead.file && remoteRead.file.id) {
        driveMeta.fileId = remoteRead.file.id;
        driveMeta.fileModifiedTime = remoteRead.file.modifiedTime || null;
        driveMeta.fileSize = remoteRead.file.size || null;
        driveMeta.fileVersion = remoteRead.file.version || null;
      }
      if (remoteRead.file && remoteRead.file.id !== lastSyncedFileId) {
        // The baseline describes a different file. Reading this file against it would
        // misread every item that file lacks as a deletion.
        driveMeta.baselineCategories = {};
      }

      if (
        remoteEnvelope
        && driveMeta.envelopeVersion
        && String(driveMeta.envelopeVersion).indexOf("2.") === 0
        && String(remoteEnvelope.version || "").indexOf("1.") === 0
      ) {
        if (resolution === "keep_local" || resolution === "keep_remote") {
          throw createDriveError(
            "unsupported_resolution",
            "The Google Drive copy uses an older data format. Verify the account/file before retrying."
          );
        }
        var schemaPending = buildPendingConflict([], remoteFile, localEnvelope, "schema_regression", trigger);
        if (typeof savePendingConflict === "function") {
          await savePendingConflict(schemaPending);
        }
        return buildSyncResult("conflict", { pendingConflict: schemaPending, reason: "schema_regression" });
      }
      var baselineCategories = driveMeta.baselineCategories;
      if (
        config.ownUploadRetry
        && remoteEnvelope
        && envelopeFingerprint(remoteEnvelope) === envelopeFingerprint(config.ownUploadRetry.uploadedEnvelope)
      ) {
        // The previous attempt already published this device's merge. Treat that attempt's
        // starting local snapshot as the baseline so a same-item re-edit during the upload
        // is a local change, not a conflict against the copy this device just wrote.
        baselineCategories = baselineCategoriesFromEnvelope(
          config.ownUploadRetry.startingLocalEnvelope,
          categoryFlags
        );
      }
      var threeWay = remoteEnvelope
        ? buildThreeWayEnvelope(
          localEnvelope,
          remoteEnvelope,
          baselineCategories,
          categoryFlags,
          resolution,
          syncOptions.syncWriterId || "",
          syncOptions.driveSyncDeletionPolicy
        )
        : null;
      var conflicts = direction === "sync" && threeWay ? threeWay.conflicts : [];
      if (direction === "sync" && conflicts.length && !resolution) {
        var pending = buildPendingConflict(conflicts, remoteFile, localEnvelope, "divergence", trigger);
        if (typeof savePendingConflict === "function") {
          await savePendingConflict(pending);
        }
        if (typeof appendAudit === "function") {
          await appendAudit({ direction: direction, status: "conflict", trigger: trigger, conflicts: conflicts });
        }
        return buildSyncResult("conflict", {
          conflicts: conflicts,
          fileId: driveMeta.fileId,
          pendingConflict: pending
        });
      }
      // resultEnvelope goes to Drive and becomes the baseline; localResultEnvelope is what this
      // device keeps. They differ only for a merge under the additive policy.
      var localResultEnvelope;
      var status;
      var reason = null;
      if (direction === "pull") {
        if (!remoteEnvelope) {
          // An empty pull ends at preview, so there is no confirm call to clear stale status.
          if (context.localState.drivePendingConflict && typeof savePendingConflict === "function") {
            await savePendingConflict(null);
          }
          if (config.preview && (syncOptions.lastDriveSyncError || syncOptions.driveAuthStatus !== "authorized")) {
            await saveSyncOptions({ driveAuthStatus: "authorized", lastDriveSyncError: null });
          }
          return buildSyncResult("noop", { reason: "no_remote_file" });
        }
        resultEnvelope = remoteEnvelope;
        localResultEnvelope = buildPulledLocalEnvelope(remoteEnvelope, localEnvelope, categoryFlags);
        status = "pulled";
      } else if (direction === "push") {
        resultEnvelope = remoteEnvelope ? localEnvelope : stampEnvelopeForInitialUpload(localEnvelope);
        localResultEnvelope = resultEnvelope;
        status = "pushed";
      } else if (!remoteEnvelope) {
        resultEnvelope = stampEnvelopeForInitialUpload(localEnvelope);
        localResultEnvelope = resultEnvelope;
        status = "pushed";
        reason = "initial_upload";
      } else if (conflicts.length && (resolution === "keep_local" || resolution === "keep_remote")) {
        resultEnvelope = threeWay.envelope;
        localResultEnvelope = threeWay.localEnvelope;
        status = resolution === "keep_local" ? "resolved_local" : "resolved_remote";
      } else {
        resultEnvelope = threeWay.envelope;
        localResultEnvelope = threeWay.localEnvelope;
        status = "merged";
      }

      if (remoteEnvelope && direction !== "pull") {
        resultEnvelope = withUnsyncedRemoteCategories(resultEnvelope, remoteEnvelope, categoryFlags);
      }

      var remoteDiffers = direction !== "pull" && (!remoteEnvelope || mergedDataDiffers(resultEnvelope, remoteEnvelope, categoryFlags));
      var localDiffers = direction !== "push" && mergedDataDiffers(localResultEnvelope, localEnvelope, categoryFlags);
      if (!remoteDiffers && !localDiffers) {
        if (remoteEnvelope) {
          // Nothing to write, but record the file and baseline this comparison was made
          // against. Without them, a device whose data already matched Drive on its first
          // sync would later read its own deletions as new items arriving from Drive.
          var settledMeta = mergeEnvelopeAfterSync(driveMeta, resultEnvelope, categoryFlags);
          if (!dataEqual(settledMeta, normalizeDriveMeta(context.localState.driveSyncMeta))) {
            await saveDriveMeta(settledMeta);
          }
        }
        if (!config.preview) {
          // Both sides already match, so an older journal has nothing left to recover and
          // would only roll back later edits on the next start.
          if (typeof savePendingConflict === "function") {
            await savePendingConflict(null);
          }
          if (typeof clearTransaction === "function") {
            await clearTransaction();
          }
        }
        return buildSyncResult("noop", { fileId: driveMeta.fileId });
      }

      var remoteSummary = remoteDiffers ? buildChangeSummary(remoteEnvelope, resultEnvelope, categoryFlags) : [];
      var localSummary = localDiffers ? buildChangeSummary(localEnvelope, localResultEnvelope, categoryFlags) : [];
      var failsafeOptions = Object.assign({}, syncOptions, {
        driveAutomaticTrigger: ["change", "periodic", "startup"].indexOf(trigger) >= 0
      });
      var failsafe = findFailsafeViolation(remoteSummary, failsafeOptions) || findFailsafeViolation(localSummary, failsafeOptions);
      var confirmationDetails = {
        direction: direction,
        localHash: envelopeFingerprint(localEnvelope),
        remoteVersion: remoteFile && remoteFile.version || null,
        resolution: resolution
      };
      if (config.preview) {
        return buildSyncResult("preview", {
          changes: remoteSummary.concat(localSummary),
          confirmationToken: await createPreviewConfirmation(confirmationDetails),
          expiresInMs: 2 * 60 * 1000,
          failsafe: failsafe,
          local: { bytes: estimatePayloadBytes(localEnvelope) },
          remote: remoteFile ? {
            id: remoteFile.id,
            modifiedTime: remoteFile.modifiedTime || null,
            size: remoteFile.size || null,
            version: remoteFile.version || null
          } : null
        });
      }
      if (config.requireConfirmation) {
        await consumePreviewConfirmation(config.confirmationToken, confirmationDetails);
      }
      if (failsafe && !config.overrideFailsafe) {
        if (resolution === "keep_local" || resolution === "keep_remote") {
          throw createDriveError(
            "unsupported_resolution",
            "This change was paused by the destructive-change safeguard. Adjust \"Protect destructive changes\" in Settings or Cancel."
          );
        }
        var failsafePending = buildPendingConflict(
          [],
          remoteFile,
          localEnvelope,
          "failsafe",
          trigger,
          { failsafe: failsafe }
        );
        if (typeof savePendingConflict === "function") {
          await savePendingConflict(failsafePending);
        }
        if (typeof appendAudit === "function") {
          await appendAudit({ direction: direction, failsafe: failsafe, status: "failsafe", trigger: trigger });
        }
        return buildSyncResult("failsafe", {
          details: failsafe,
          pendingConflict: failsafePending
        });
      }

      var localFingerprint = envelopeFingerprint(localEnvelope);
      await assertLocalUnchanged(localFingerprint);
      var backupRef = null;
      if (typeof saveBackup === "function") {
        backupRef = await saveBackup({
          at: nowMs(),
          direction: direction,
          localEnvelope: localDiffers ? localEnvelope : null,
          remoteEnvelope: remoteDiffers ? remoteEnvelope : null
        });
      }
      var transaction = {
        backupRef: backupRef,
        direction: direction,
        expectedRemoteVersion: remoteFile && remoteFile.version || null,
        phase: "prepared",
        recovery: {
          localSnapshotRequired: localDiffers,
          remoteSnapshotRequired: remoteDiffers
        },
        resultEnvelope: resultEnvelope,
        resultHash: envelopeFingerprint(resultEnvelope),
        startedAt: nowMs()
      };
      if (typeof saveTransaction === "function") {
        journalOpen = true;
        await saveTransaction(transaction);
      }

      if (remoteDiffers) {
        var writtenFile = await writeRemoteEnvelopeVerified(requestDriveApi, remoteFile, resultEnvelope);
        remoteWriteVerified = true;
        driveMeta.fileId = writtenFile.id || driveMeta.fileId;
        driveMeta.fileModifiedTime = writtenFile.modifiedTime || null;
        driveMeta.fileSize = writtenFile.size || null;
        driveMeta.fileVersion = writtenFile.version || null;
        transaction.phase = "remote_verified";
        if (typeof saveTransaction === "function") {
          await saveTransaction(transaction);
        }
      }
      if (localDiffers) {
        // The exclusive step can wait behind other operations. Recovery after a stop in that wait
        // would roll back what they saved, so the journal is closed until the write itself.
        if (typeof clearTransaction === "function") {
          await clearTransaction();
        }
        // One exclusive step: an edit saved between the check and the write would be overwritten.
        await runExclusive(async function() {
          await assertLocalUnchanged(localFingerprint);
          if (typeof saveTransaction === "function") {
            await saveTransaction(transaction);
          }
          localWriteStarted = true;
          await savePatches(buildPatchesFromEnvelope(localResultEnvelope, categoryFlags), {
            direction: direction === "pull" ? "pull" : "merge",
            source: "drive"
          });
        });
        transaction.phase = "local_written";
        if (typeof saveTransaction === "function") {
          await saveTransaction(transaction);
        }
      }

      driveMeta = mergeEnvelopeAfterSync(driveMeta, resultEnvelope, categoryFlags);
      await saveDriveMeta(driveMeta);
      await saveSyncOptions({
        lastDriveSync: nowMs(),
        lastDriveSyncError: null
      });
      if (typeof savePendingConflict === "function") {
        await savePendingConflict(null);
      }
      // Closed before the audit, which can wait: recovery would undo the finished sync.
      if (typeof clearTransaction === "function") {
        await clearTransaction();
      }
      var changedCategoryIds = remoteSummary.concat(localSummary).filter(function(entry) {
        return entry.added || entry.deleted || entry.changed;
      }).map(function(entry) {
        return entry.categoryId;
      });
      // An audit record is itself new history. Recording a run that only moved history
      // would make the next sync non-idle again, forever.
      var historyOnlyRun = changedCategoryIds.length > 0 && changedCategoryIds.every(function(categoryId) {
        return categoryId === "history";
      });
      if (typeof appendAudit === "function" && !historyOnlyRun) {
        await appendAudit({
          changes: remoteSummary.concat(localSummary),
          direction: direction,
          status: status,
          trigger: trigger
        });
      }
      return buildSyncResult(status, {
        changes: remoteSummary.concat(localSummary),
        conflicts: conflicts,
        fileId: driveMeta.fileId,
        reason: reason
      });
    } catch (error) {
      if (
        journalOpen
        && !localWriteStarted
        && !(error && error.code === "drive_verification_failed")
        && typeof clearTransaction === "function"
      ) {
        // Nothing local was written, so replaying the backup could only undo later edits.
        try {
          await clearTransaction();
        } catch (clearError) {
          if (root.ExtensityLogger && typeof root.ExtensityLogger.warn === "function") {
            root.ExtensityLogger.warn("drive_journal_clear_failed", { message: clearError && clearError.message });
          }
        }
      }
      if (error && error.code === "auth" && token) {
        await clearDriveAuthToken(token);
      }
      var normalized = normalizeDriveError(error, "sync_failed");
      if (
        normalized.code === "drive_concurrent_update"
        && remoteWriteVerified
        && resultEnvelope
        && localEnvelope
      ) {
        normalized.ownUploadRetry = {
          startingLocalEnvelope: localEnvelope,
          uploadedEnvelope: resultEnvelope
        };
      }
      throw normalized;
    }
  }

  /**
   * Coordinates a Drive synchronization while preventing overlapping runs and retrying eligible concurrent-update conflicts.
   * @param {Object} [options] - Synchronization configuration, including direction, trigger, and conflict resolution settings.
   * @return {Object} The synchronization result.
   */
  async function syncDrive(options) {
    if (activeSyncPromise) {
      if (options && (options.interactive !== false || options.trigger === "manual" || options.trigger === "preview")) {
        return activeSyncPromise.catch(function() {}).then(function() {
          return syncDrive(options);
        });
      }
      return activeSyncPromise;
    }
    var config = options || {};
    activeSyncPromise = (async function() {
      var attempt = 0;
      var ownUploadRetry = null;
      while (true) {
        try {
          return await runSyncDrive(Object.assign({}, config, { ownUploadRetry: ownUploadRetry }));
        } catch (error) {
          attempt += 1;
          if (
            error && error.code === "drive_concurrent_update"
            && !config.resolution
            && (config.direction || "sync") === "sync"
            && attempt < DRIVE_MAX_CONCURRENCY_RETRIES
          ) {
            ownUploadRetry = error.ownUploadRetry || null;
            continue;
          }
          throw error;
        }
      }
    })();
    try {
      return await activeSyncPromise;
    } finally {
      activeSyncPromise = null;
    }
  }

  /**
   * Builds a status snapshot for Drive synchronization and local sync state.
   * @param {Object} [options] - Options for loading the current extension context.
   * @param {Function} [options.loadContext] - Loads the extension context used to build the snapshot.
   * @return {Object} The synchronization configuration, authentication status, local payload details, remote file metadata, pending conflict, transaction, and backup status.
   */
  async function getDriveSyncStatus(options) {
    var manifest = chrome.runtime.getManifest();
    var loadContext = options && options.loadContext;
    var context = typeof loadContext === "function" ? await loadContext() : { localState: {}, options: {} };
    var environment = context.extensionEnvironment || await getExtensionEnvironment();
    var driveMeta = normalizeDriveMeta(context.driveSyncMeta || context.localState && context.localState.driveSyncMeta);
    var localEnvelope = buildEnvelope(
      context,
      normalizeCategoryFlags(context.options.driveSyncCategories),
      context.options.syncWriterId || ""
    );
    var webAuthPreferred = await shouldPreferWebAuth();
    var preferredAuthProvider = webAuthPreferred ? "web_fallback" : "chrome_identity";
    return {
      categories: normalizeCategoryFlags(context.options.driveSyncCategories),
      authProvider: preferredAuthProvider,
      configured: isDriveAuthConfigured(manifest, preferredAuthProvider),
      driveAuthStatus: context.options.driveAuthStatus || "unknown",
      driveSync: !!context.options.driveSync,
      extensionId: context.extensionId || environment.extensionId || "",
      intervalMinutes: context.options.driveAutoSyncIntervalMinutes || 60,
      installType: normalizeInstallType(context.installType || environment.installType || "unknown"),
      lastDriveSync: context.options.lastDriveSync || null,
      lastDriveSyncError: context.options.lastDriveSyncError || null,
      fileId: driveMeta.fileId || null,
      local: {
        bytes: estimatePayloadBytes(localEnvelope),
        updatedAt: localEnvelope.exportedAt
      },
      pendingConflict: context.localState.drivePendingConflict || null,
      remote: {
        id: driveMeta.fileId || null,
        modifiedTime: driveMeta.fileModifiedTime || null,
        size: driveMeta.fileSize || null,
        version: driveMeta.fileVersion || null
      },
      transaction: context.localState.driveSyncTxn || null,
      backupAvailable: !!(context.localState.driveSyncBackups && context.localState.driveSyncBackups.length),
      webAuthPreferred: webAuthPreferred,
      webFallbackConfigured: isDriveWebOAuthConfigured(),
      webClientId: getDriveWebClientId()
    };
  }

  root.ExtensityDriveSync = {
    CATEGORY_IDS: CATEGORY_IDS,
    CATEGORY_LABELS: CATEGORY_LABELS,
    DEFAULT_CATEGORY_FLAGS: DEFAULT_CATEGORY_FLAGS,
    DELETION_POLICIES: DELETION_POLICIES,
    DELETION_POLICY_ADDITIVE: DELETION_POLICY_ADDITIVE,
    DELETION_POLICY_MIRROR: DELETION_POLICY_MIRROR,
    DRIVE_FILE_NAME: DRIVE_FILE_NAME,
    applyCategoryToPatches: applyCategoryToPatches,
    buildCategoryData: buildCategoryData,
    buildEnvelope: buildEnvelope,
    buildChangeSummary: buildChangeSummary,
    buildPatchesFromEnvelope: buildPatchesFromEnvelope,
    buildResolvedEnvelope: buildResolvedEnvelope,
    buildThreeWayEnvelope: buildThreeWayEnvelope,
    bumpCategoryTimestamp: bumpCategoryTimestamp,
    createDriveFile: createDriveFile,
    deleteDriveFile: deleteDriveFile,
    mergeCategoryData: mergeCategoryData,
    describeDrivePendingConflict: describeDrivePendingConflict,
    detectConflicts: detectConflicts,
    detectBraveBrowser: detectBraveBrowser,
    enabledCategoryList: enabledCategoryList,
    acquireDriveToken: acquireDriveToken,
    getExtensionEnvironment: getExtensionEnvironment,
    getDriveSyncStatus: getDriveSyncStatus,
    findFailsafeViolation: findFailsafeViolation,
    hasPendingPreviewConfirmation: hasPendingPreviewConfirmation,
    isDriveConflictResolvable: isDriveConflictResolvable,
    isDriveWebOAuthConfigured: isDriveWebOAuthConfigured,
    isOAuthConfigured: isOAuthConfigured,
    isGoogleClientIdFormat: isGoogleClientIdFormat,
    normalizeDriveError: normalizeDriveError,
    normalizeCategoryFlags: normalizeCategoryFlags,
    normalizeDeletionPolicy: normalizeDeletionPolicy,
    normalizeDriveMeta: normalizeDriveMeta,
    retryDriveApiRequest: retryDriveApiRequest,
    selectNewestDriveFile: selectNewestDriveFile,
    setWebClientId: setWebClientId,
    syncDrive: syncDrive,
    testDriveConnection: testDriveConnection
  };
})(typeof window !== "undefined" ? window : self);
