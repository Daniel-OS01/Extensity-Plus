(function bootstrapPopupWidthEarly() {
  var storage = typeof ExtensityStorage !== "undefined" ? ExtensityStorage : null;
  if (!storage || typeof storage.applyPopupWidthCss !== "function") {
    return;
  }

  try {
    if (typeof sessionStorage !== "undefined") {
      var cached = sessionStorage.getItem(storage.POPUP_WIDTH_SESSION_KEY);
      if (cached) {
        storage.applyPopupWidthCss(cached);
      }
    }
  } catch (error) {
    // ignore — sessionStorage may be unavailable
  }

  if (typeof storage.getArea === "function") {
    storage.getArea("sync", ["popupWidthPx"]).then(function(result) {
      var width = storage.applyPopupWidthCss(result && result.popupWidthPx);
      try {
        if (typeof sessionStorage !== "undefined") {
          sessionStorage.setItem(storage.POPUP_WIDTH_SESSION_KEY, String(width));
        }
      } catch (error) {
        // ignore
      }
    }).catch(function() {
      // ignore — popup keeps cached/default width
    });
  }
})();

function levenshteinWithin(source, query, limit) {
  var left = source.toLowerCase();
  var right = query.toLowerCase();

  if (Math.abs(left.length - right.length) > limit) {
    return false;
  }

  // Two rows are allocated once and swapped per row, instead of a new row array per iteration.
  var previous = [];
  var current = [];
  for (var index = 0; index <= right.length; index += 1) {
    previous[index] = index;
  }

  for (var row = 1; row <= left.length; row += 1) {
    current[0] = row;
    var rowMin = current[0];

    for (var column = 1; column <= right.length; column += 1) {
      var cost = left[row - 1] === right[column - 1] ? 0 : 1;
      current[column] = Math.min(
        current[column - 1] + 1,
        previous[column] + 1,
        previous[column - 1] + cost
      );
      rowMin = Math.min(rowMin, current[column]);
    }

    if (rowMin > limit) {
      return false;
    }
    var swap = previous;
    previous = current;
    current = swap;
  }

  return previous[right.length] <= limit;
}

// Chrome wraps RTL extension names in invisible bidi controls, which break prefix and word matching.
function stripBidiControls(value) {
  return value.replace(/[\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, "");
}

// Returns a relevance score for a single text field against query.
// Higher = better match. 0 = no match.
function scoreText(text, query) {
  if (!text || !query) { return 0; }
  var lower = stripBidiControls(text.toLowerCase());
  var i, words;
  query = stripBidiControls(query);
  if (!query) { return 0; }

  if (lower === query) { return 1000; }
  var matchIndex = lower.indexOf(query);
  if (matchIndex === 0) { return 600; }

  // A whole-word match or word-prefix match implies a substring match, so the
  // split is only needed once a substring hit is known, or for fuzzy matching.
  // Any word-prefix hit is already a substring hit and scores 200 here.
  if (matchIndex !== -1) {
    words = lower.split(/\s+/);
    for (i = 0; i < words.length; i++) {
      if (words[i] === query) { return 400; }
    }
    return 200;
  }

  if (query.length < 3) { return 0; }

  words = lower.split(/\s+/);
  for (i = 0; i < words.length; i++) {
    if (levenshteinWithin(words[i], query, 1)) { return 60; }
  }
  for (i = 0; i < words.length; i++) {
    if (levenshteinWithin(words[i], query, 2)) { return 25; }
  }

  return 0;
}

window.ExtensityPopupInternals = { scoreText: scoreText };

document.addEventListener("DOMContentLoaded", function() {
  function normalizePopupState(state) {
    return state && state.options ? state : null;
  }

  function markPopupBindingsReady() {
    if (!document.body) {
      return;
    }

    if (document.body.classList && typeof document.body.classList.add === "function") {
      document.body.classList.remove("popup-bindings-pending");
      document.body.classList.add("popup-bindings-ready");
      return;
    }

    var classes = (document.body.className || "").split(/\s+/).filter(function(name) {
      return !!name && name !== "popup-bindings-pending" && name !== "popup-bindings-ready";
    });
    classes.push("popup-bindings-ready");
    document.body.className = classes.join(" ");
  }

  function syncTemplateMount(mountId, templateId, viewModel) {
    var mountNode = document.getElementById(mountId);
    if (!mountNode) {
      return;
    }

    var currentTemplateId = mountNode.getAttribute("data-template-id") || "";
    var nextTemplateId = templateId || "";
    if (currentTemplateId === nextTemplateId) {
      return;
    }

    if (!templateId) {
      mountNode.textContent = "";
      mountNode.setAttribute("data-template-id", "");
      return;
    }

    mountNode.textContent = "";
    mountNode.setAttribute("data-template-id", nextTemplateId);
    var templateNode = document.getElementById(templateId);
    if (!templateNode || !templateNode.content) {
      mountNode.textContent = "";
      mountNode.setAttribute("data-template-id", "");
      return;
    }

    mountNode.appendChild(templateNode.content.cloneNode(true));
    if (viewModel && viewModel._popupBindingsReady === true && typeof ko.applyBindingsToDescendants === "function") {
      ko.applyBindingsToDescendants(viewModel, mountNode);
    }
  }

  function mountPopupHeaderIfEnabled(state, viewModel) {
    var safeState = normalizePopupState(state);
    var shouldHideHeader = !safeState || safeState.options.showHeader !== true;
    if (shouldHideHeader || state.options.showHeader !== true) {
      syncTemplateMount("popup-header-mount", null, viewModel);
      return;
    }

    syncTemplateMount("popup-header-mount", "popup-header-template", viewModel);
  }

  function mountPopupSortToolbar(state, viewModel) {
    var safeState = normalizePopupState(state);
    var showPopupSort = safeState && safeState.options.showPopupSort === true;
    var templateId = showPopupSort ? "popup-sort-toolbar-template" : "popup-sort-toolbar-error-template";
    syncTemplateMount("popup-sort-toolbar-mount", templateId, viewModel);
  }

  // Returns a composite relevance score for an extension against query.
  function scoreExtension(extension, query) {
    if (!query) { return 0; }
    var aliasScore = scoreText(extension.alias ? extension.alias() : "", query);
    var nameScore = scoreText(extension.name ? extension.name() : "", query);
    var primaryScore = Math.max(aliasScore, nameScore);
    var descScore = Math.round(scoreText(extension.description ? extension.description() : "", query) * 0.2);
    return primaryScore + descScore;
  }

  function focusSiblingRow(target, direction) {
    var rows = Array.prototype.slice.call(document.querySelectorAll(".keyboard-row"));
    var index = rows.indexOf(target);
    if (index === -1) {
      return;
    }

    var next = rows[index + direction];
    if (next) {
      next.focus();
    }
  }

  function profilePills() {
    return Array.prototype.slice.call(document.querySelectorAll("#profiles .keyboard-row"));
  }

  function SearchViewModel() {
    var self = this;
    self.q = ko.observable("");

    self.matchesExtension = function(extension) {
      var query = (self.q() || "").trim().toLowerCase();
      if (!query) { return true; }
      return scoreExtension(extension, query) > 0;
    };
  }

  function SwitchViewModel(owner) {
    var self = this;
    self.owner = owner;
    self.restoreList = ko.observableArray([]);

    self.any = ko.computed(function() {
      return self.restoreList().length > 0;
    });

    self.toggleStyle = ko.pureComputed(function() {
      return self.any() ? "fa-toggle-off" : "fa-toggle-on";
    });

    self.flip = function() {
      self.owner.performAction(ExtensityApi.toggleAll());
    };

    self.undo = function() {
      self.owner.performAction(ExtensityApi.undoLast());
    };
  }

  function ExtensityViewModel() {
    var self = this;
    self.loading = ko.observable(true);
    self.error = ko.observable("");
    self.busy = ko.observable(false);
    self.opts = new OptionsCollection();
    self.profiles = new ProfileCollectionModel();
    self.exts = new ExtensionCollectionModel();
    self.dismissals = new DismissalsCollection();
    self.search = new SearchViewModel();

    self.isSearching = ko.pureComputed(function() {
      return !!(self.search.q() || "").trim();
    });

    self.showContent = ko.pureComputed(function() {
      return !self.loading() && !self.isSearching();
    });

    self.searchResults = ko.computed(function() {
      var query = (self.search.q() || "").trim().toLowerCase();
      if (!query) { return []; }
      var all = self.exts.items();
      var scored = [];
      var i, s;
      for (i = 0; i < all.length; i++) {
        s = scoreExtension(all[i], query);
        if (s > 0) { scored.push({ item: all[i], score: s }); }
      }
      scored.sort(function(a, b) { return b.score - a.score; });
      var result = [];
      for (i = 0; i < scored.length; i++) { result.push(scored[i].item); }
      return result;
    }).extend({ countable: null });

    self.searchEmpty = ko.pureComputed(function() {
      return self.isSearching() && !self.loading() && self.searchResults().length === 0;
    });

    self.switch = new SwitchViewModel(self);
    self.activeProfile = ko.observable(null);
    self.expandedExtensionId = ko.observable(null);
    self.extensionProfileMembership = ko.observable({});
    self.undoDepth = ko.observable(0);

    self.bodyClass = ko.pureComputed(function() {
      var classes = [];
      classes.push(self.opts.viewMode() === "grid" ? "grid-view" : "list-view");
      if (self.opts.viewMode() === "list") {
        classes.push("popup-list-style-" + self.opts.popupListStyle());
      }
      if (self.opts.contrastMode() === "high") {
        classes.push("high-contrast");
      }
      var scheme = self.opts.colorScheme();
      if (scheme === "dark") { classes.push("dark-mode"); }
      if (scheme === "light") { classes.push("light-mode"); }
      classes.push(self.opts.popupActionRowLayout() === "vertical" ? "action-layout-vertical" : "action-layout-horizontal");
      classes.push(self.opts.popupHeaderIconSize() === "compact" ? "popup-header-icons-compact" : "popup-header-icons-normal");
      classes.push("popup-scrollbar-" + self.opts.popupScrollbarMode());
      classes.push(self.opts.popupTableActionPanelPosition() === "below_name" ? "table-action-panel-below-name" : "table-action-panel-side");
      classes.push(self.opts.popupProfilePillTextMode() === "icons_only" ? "profile-pill-icons-only" : "profile-pill-text-visible");
      classes.push(self.opts.popupProfilePillShowIcons() || self.opts.popupProfilePillTextMode() === "icons_only" ? "profile-pill-icons-visible" : "profile-pill-icons-hidden");
      return classes.join(" ");
    });

    self.scrollbarClass = ko.pureComputed(function() {
      return "popup-scrollbar-" + self.opts.popupScrollbarMode();
    });

    self.isCompactPopupList = ko.pureComputed(function() {
      return self.opts.viewMode() === "list" && self.opts.popupListStyle() === "compact";
    });

    self.isTablePopupList = ko.pureComputed(function() {
      return self.opts.viewMode() === "list" && self.opts.popupListStyle() === "table";
    });

    self.assignableProfiles = ko.pureComputed(function() {
      return self.profiles.items().filter(function(profile) {
        return !profile.reserved() || profile.name() === "__always_on" || profile.name() === "__base" || profile.name() === "__favorites";
      });
    });

    self.profileMembershipRows = ko.pureComputed(function() {
      var expandedId = self.expandedExtensionId();
      var memberMap = expandedId ? (self.extensionProfileMembership()[expandedId] || {}) : {};
      return self.profiles.items().filter(function(profile) {
        return !profile.reserved() || profile.name() === "__always_on" || profile.name() === "__base" || profile.name() === "__favorites";
      }).map(function(profile) {
        var profileName = profile.name();
        var isMember = !!memberMap[profileName];
        return {
          label: ExtensityUtils.isolateText(profile.short_name()) + " \u00b7 " + (isMember ? "Remove" : "Add"),
          active: isMember,
          toggleFn: function() {
            if (!expandedId) { return false; }
            self.performAction(ExtensityApi.updateExtensionProfileMembership(expandedId, profileName, !isMember));
            return false;
          }
        };
      });
    });

    self.profileDropdownOptions = ko.pureComputed(function() {
      var expandedId = self.expandedExtensionId();
      var memberMap = expandedId ? (self.extensionProfileMembership()[expandedId] || {}) : {};
      return self.profiles.items().filter(function(profile) {
        return !profile.reserved();
      }).map(function(profile) {
        var profileName = profile.name();
        var isMember = !!memberMap[profileName];
        return {
          label: (isMember ? "\u2713 " : "\u2003") + profile.short_name(),
          value: profileName
        };
      });
    });

    self.onProfileMembershipChange = function(data, event) {
      var selectedName = event.target.value;
      event.target.value = "";
      if (!selectedName || !self.expandedExtensionId()) { return false; }
      var expandedId = self.expandedExtensionId();
      var memberMap = self.extensionProfileMembership()[expandedId] || {};
      var isMember = !!memberMap[selectedName];
      self.performAction(ExtensityApi.updateExtensionProfileMembership(expandedId, selectedName, !isMember));
      return false;
    };

    ko.computed(function() {
      var itemPadding = parseFloat(self.opts.itemPaddingPx());
      var itemVerticalSpace = parseFloat(self.opts.itemVerticalSpacePx());
      function px(value, fallback) {
        var parsed = parseFloat(value);
        return (isFinite(parsed) ? parsed : fallback) + "px";
      }
      var style = document.documentElement.style;
      style.setProperty("--font-size", px(self.opts.fontSizePx(), 12));
      style.setProperty("--item-padding-v", (isFinite(itemPadding) ? Math.max(itemPadding, 0) : 10) + "px");
      style.setProperty("--item-padding-v-adjust", (isFinite(itemPadding) ? Math.min(itemPadding, 0) : 0) + "px");
      style.setProperty("--item-padding-x", px(self.opts.itemPaddingXPx(), 12));
      style.setProperty("--item-name-gap", px(self.opts.itemNameGapPx(), 10));
      style.setProperty("--item-spacing", px(self.opts.itemSpacingPx(), 8));
      style.setProperty("--item-v-space", (isFinite(itemVerticalSpace) ? Math.max(itemVerticalSpace, 0) : 0) + "px");
      style.setProperty("--item-v-space-adjust", (isFinite(itemVerticalSpace) ? Math.min(itemVerticalSpace, 0) : 0) + "px");
      style.setProperty("--extension-icon-size", px(self.opts.extensionIconSizePx(), 16));
      style.setProperty("--popup-main-padding-x", px(self.opts.popupMainPaddingPx(), 0));
      var popupWidth = ExtensityStorage.applyPopupWidthCss(self.opts.popupWidthPx());
      try {
        if (typeof sessionStorage !== "undefined") {
          sessionStorage.setItem(ExtensityStorage.POPUP_WIDTH_SESSION_KEY, String(popupWidth));
        }
      } catch (error) {
        // ignore — sessionStorage may be unavailable
      }
      if (self.opts.accentColor()) { style.setProperty("--accent", self.opts.accentColor()); }
      if (self.opts.popupBgColor()) { document.body.style.background = self.opts.popupBgColor(); }
      if (self.opts.fontFamily()) { document.body.style.fontFamily = self.opts.fontFamily(); }
    });

    self.activeProfileObj = ko.pureComputed(function() {
      var name = self.activeProfile();
      if (!name) { return null; }
      var found = null;
      self.profiles.items().forEach(function(p) {
        if (p.name() === name) { found = p; }
      });
      return found;
    });

    self.activeProfileBadgeStyle = ko.pureComputed(function() {
      var p = self.activeProfileObj();
      return p ? "border-left-color:" + p.color() : "";
    });

    self.activeProfileIconClass = ko.pureComputed(function() {
      var p = self.activeProfileObj();
      return p ? "fa " + p.icon() : "fa";
    });

    self.activeProfileName = ko.pureComputed(function() {
      var p = self.activeProfileObj();
      return p ? p.short_name() : "";
    });

    self.profilePillIconsOnly = ko.pureComputed(function() {
      return self.opts.popupProfilePillTextMode() === "icons_only";
    });

    self.showProfilePillCheck = function(profile) {
      return !self.profilePillIconsOnly() && profile.isActive();
    };

    self.showProfilePillReservedIcon = function(profile, reservedName) {
      if (profile.name() !== reservedName) {
        return false;
      }
      if (self.profilePillIconsOnly()) {
        return true;
      }
      return self.opts.popupProfilePillShowIcons() && !profile.isActive();
    };

    self.showProfilePillCustomIcon = function(profile) {
      if (profile.reserved() || !profile.icon()) {
        return false;
      }
      if (self.profilePillIconsOnly()) {
        return true;
      }
      return self.opts.popupProfilePillShowIcons() && !profile.isActive();
    };

    self.showProfilePillText = function() {
      return !self.profilePillIconsOnly();
    };

    self.decorateProfileRow = function(profile) {
      function profileTooltipText() {
        return profile.reserved() ? profile.short_name() : profile.name();
      }

      profile.selectProfile = function() {
        self.setProfile(profile);
      };
      profile.pillKeydown = function(data, event) {
        self.handleProfileKeydown(profile, event);
      };
      profile.pillAriaLabel = ko.pureComputed(function() {
        return profileTooltipText() + ", extensions: " + profile.itemCount();
      });
      profile.profileTooltip = ko.pureComputed(function() {
        return profileTooltipText();
      });
      profile.showPillCheck = ko.pureComputed(function() {
        return self.showProfilePillCheck(profile);
      });
      profile.showAlwaysOnIcon = ko.pureComputed(function() {
        return self.showProfilePillReservedIcon(profile, "__always_on");
      });
      profile.showBaseIcon = ko.pureComputed(function() {
        return self.showProfilePillReservedIcon(profile, "__base");
      });
      profile.showFavoritesIcon = ko.pureComputed(function() {
        return self.showProfilePillReservedIcon(profile, "__favorites");
      });
      profile.showCustomIcon = ko.pureComputed(function() {
        return self.showProfilePillCustomIcon(profile);
      });
      profile.showPillText = ko.pureComputed(function() {
        return self.showProfilePillText();
      });
      profile.showPillCount = ko.pureComputed(function() {
        return self.showProfilePillText();
      });
    };

    self.decorateItemRow = function(item) {
      item.showDefaultRow = ko.pureComputed(function() {
        return !item.isApp() && !self.isCompactPopupList() && !self.isTablePopupList();
      });
      item.showTableRow = ko.pureComputed(function() {
        return !item.isApp() && self.isTablePopupList();
      });
      item.showCompactRow = ko.pureComputed(function() {
        return !item.isApp() && self.isCompactPopupList();
      });
      item.showAppRow = ko.pureComputed(function() {
        return item.isApp();
      });
      item.rowExpanded = ko.pureComputed(function() {
        return self.expandedExtensionId() === item.id();
      });
      item.rowClick = function() {
        if (item.isApp()) {
          self.launchApp(item);
          return;
        }
        self.toggleExtension(item);
      };
      item.rowKeydown = function(data, event) {
        self.handleRowKeydown(item, event);
      };
      item.compactRowKeydown = function(data, event) {
        self.handleCompactRowKeydown(item, event);
      };
      item.tableRowKeydown = function(data, event) {
        self.handleTableRowKeydown(item, event);
      };
      item.toggleCompactAction = function() {
        self.toggleCompactExtension(item);
      };
      item.toggleCompactRowAction = function() {
        self.toggleCompactRow(item);
      };
      item.toggleTableRowAction = function() {
        self.toggleTableRow(item);
      };
      item.openManageAction = function() {
        return self.openManagePage(item);
      };
      item.openPermissionsAction = function() {
        return self.openPermissionsPage(item);
      };
      item.addActiveSiteToUrlRulesAction = function() {
        return self.addActiveSiteToUrlRulesAction(item);
      };
      item.addActiveSiteEnabled = self.addActiveSiteEnabled;
      item.addActiveSiteTooltip = self.addActiveSiteTooltip;
      item.openStoreAction = function() {
        return self.openChromeWebStore(item);
      };
      item.removeAction = function() {
        return self.removeExtension(item);
      };
      item.pinToToolbarAction = function() {
        return self.openBrowserPinSettings(item);
      };
      item.launchOptionsAction = function() {
        return self.launchOptions(item);
      };
      item.pinToToolbarTitle = ko.pureComputed(function() {
        return "Pin to browser toolbar";
      });
      item.pinToToolbarIconClass = ko.pureComputed(function() {
        return "fa-thumb-tack";
      });
      item.showOptionsButton = ko.pureComputed(function() {
        return self.opts.showOptions() && !!item.optionsUrl() && !item.disabled();
      });
      item.showVersionCategoryLine = ko.pureComputed(function() {
        return self.opts.showPopupVersionChips() && !!item.versionCategoryLine();
      });
      item.showVersionChip = ko.pureComputed(function() {
        return self.opts.showPopupVersionChips() && !!item.version();
      });
      item.showCategorySubtitle = ko.pureComputed(function() {
        return self.opts.showPopupVersionChips() && !!item.category();
      });
      item.profileDropdownOptions = ko.pureComputed(function() {
        var memberMap = self.extensionMembershipMap(item);
        return self.assignableProfiles().map(function(profile) {
          var profileName = profile.name();
          return {
            label: (memberMap[profileName] ? "\u2713 " : "\u2003") + profile.short_name(),
            value: profileName
          };
        });
      });
      item.onProfileMembershipChange = function(data, event) {
        var selectedName = event.target.value;
        event.target.value = "";
        if (!selectedName) {
          return false;
        }
        var isMember = self.isExtensionInProfile(item, selectedName);
        self.performAction(ExtensityApi.updateExtensionProfileMembership(item.id(), selectedName, !isMember));
        return false;
      };
    };

    self.canUndo = ko.pureComputed(function() {
      return self.undoDepth() > 0;
    });

    self.viewToggleIcon = ko.pureComputed(function() {
      return self.opts.viewMode() === "grid" ? "fa-list" : "fa-th-large";
    });

    self.applyState = function(state) {
      mountPopupHeaderIfEnabled(state, self);
      mountPopupSortToolbar(state, self);
      self.opts.apply(state.options);
      self.activeProfile(state.options.activeProfile);
      self.profiles.localProfiles(state.profiles && state.profiles.localProfiles ? true : false);
      self.profiles.items((state.profiles && state.profiles.items ? state.profiles.items : []).map(function(profile) {
        var model = new ProfileModel(profile.name, profile.items, {
          color: profile.color,
          icon: profile.icon
        });
        self.decorateProfileRow(model);
        return model;
      }));
      self.exts.items((state.extensions || []).map(function(extension) {
        var model = new ExtensionModel(extension);
        self.decorateItemRow(model);
        return model;
      }));
      self.switch.restoreList(state.localState.bulkToggleRestore || []);
      self.undoDepth((state.localState.undoStack || []).length);

      // Mark active profile pill
      self.profiles.items().forEach(function(profile) {
        profile.isActive(profile.name() === state.options.activeProfile);
        profile.popupLabel(ExtensityPopupLabels.formatProfileBadgeLabel(
          profile.name(),
          self.opts.popupProfilePillTextMode(),
          self.opts.popupProfilePillSingleWordChars()
        ));
      });

      // Compute profile membership badges for each extension
      var normalProfileMap = {};
      var baseMembershipMap = {};
      var colorIndex = 0;
      var badgeMode = self.opts.popupProfileBadgeTextMode();
      var singleWordChars = self.opts.popupProfileBadgeSingleWordChars();
      function buildProfileBadge(name, colorClass, badgeStyle, title) {
        return {
          badgeStyle: badgeStyle || "",
          colorClass: colorClass || "",
          name: ExtensityPopupLabels.formatProfileBadgeLabel(name, badgeMode, singleWordChars),
          title: title || name
        };
      }

      self.profiles.items().forEach(function(profile) {
        if (profile.name() === "__base") {
          profile.items().forEach(function(extId) {
            baseMembershipMap[extId] = true;
          });
          return;
        }
        if (profile.reserved()) {
          return;
        }

        var hexColor = profile.color();
        var isHex = hexColor && hexColor.indexOf("#") === 0;
        var colorClass = isHex ? "" : ("profile-color-" + (colorIndex % 5));
        var badgeStyle = isHex ? ("border-left-color:" + hexColor) : "";
        var badgeTitle = profile.name();
        colorIndex += 1;
        profile.items().forEach(function(extId) {
          if (!normalProfileMap[extId]) { normalProfileMap[extId] = []; }
          normalProfileMap[extId].push(buildProfileBadge(profile.name(), colorClass, badgeStyle, badgeTitle));
        });
      });
      self.exts.items().forEach(function(ext) {
        var badges = [];
        var isAlwaysOn = ext.alwaysOn();
        var isBaseMember = !!baseMembershipMap[ext.id()];
        var normalBadges = (normalProfileMap[ext.id()] || []).slice();
        if (isAlwaysOn && self.opts.showAlwaysOnBadge()) {
          badges.push(buildProfileBadge("__always_on", "always-on-badge", "", "Always On"));
        }
        if (isBaseMember) {
          badges.push(buildProfileBadge("__base", "base-badge", "", "Base"));
        }
        if (!isAlwaysOn) {
          badges = badges.concat(normalBadges.slice(0, 3));
          if (normalBadges.length > 3) {
            badges.push({
              badgeStyle: "",
              colorClass: "profile-overflow-badge",
              name: "+" + (normalBadges.length - 3),
              title: "Hidden profiles: " + normalBadges.slice(3).map(function(badge) {
                return ExtensityUtils.isolateText(badge.title);
              }).join(", ")
            });
          }
        }
        ext.profileBadges(badges);
      });

      var profileMembership = {};
      self.profiles.items().forEach(function(profile) {
        profile.items().forEach(function(extensionId) {
          if (!profileMembership[extensionId]) {
            profileMembership[extensionId] = {};
          }
          profileMembership[extensionId][profile.name()] = true;
        });
      });
      self.extensionProfileMembership(profileMembership);

      if (self.expandedExtensionId() && !self.exts.find(self.expandedExtensionId())) {
        self.expandedExtensionId(null);
      }

      document.body.className = self.bodyClass() + " popup-bindings-ready";
      document.documentElement.className = self.scrollbarClass();
      if (window.ExtensityTooltips && window.ExtensityTooltips.applyAutoTooltips) {
        window.ExtensityTooltips.applyAutoTooltips(document.body);
      }
      self.loading(false);
      self.error("");

      _.defer(function() {
        var searchInput = document.querySelector("#search input");
        // A pill holds focus here only after it was activated by keyboard: leave it there.
        if (searchInput && profilePills().indexOf(document.activeElement) === -1) { searchInput.focus(); }
      });
    };

    self.performAction = function(request) {
      self.busy(true);
      self.error("");

      return request.then(function(payload) {
        if (payload.state) {
          self.applyState(payload.state);
        }
      }).catch(function(error) {
        if (error.state) {
          self.applyState(error.state);
        }
        self.error(error.message);
      }).finally(function() {
        self.busy(false);
      });
    };

    self.refresh = function() {
      self.loading(true);
      return self.performAction(ExtensityApi.getState());
    };

    self.activeSiteSupported = ko.observable(false);
    self.activeSiteHost = ko.observable("");

    self.addActiveSiteEnabled = ko.pureComputed(function() {
      return self.activeSiteSupported();
    });

    self.addActiveSiteTooltip = ko.pureComputed(function() {
      if (!self.activeSiteSupported()) {
        return "URL rules only support http and https sites";
      }
      var host = self.activeSiteHost();
      return host ? "Add " + host + " to URL Rules" : "Add this site to URL Rules";
    });

    self._activeSiteRawUrl = "";

    self.refreshActiveSiteContext = function() {
      if (!chrome || !chrome.tabs || typeof chrome.tabs.query !== "function") {
        self.activeSiteSupported(false);
        self.activeSiteHost("");
        self._activeSiteRawUrl = "";
        return;
      }
      chrome.tabs.query({ active: true, lastFocusedWindow: true }, function(tabs) {
        if (chrome.runtime && chrome.runtime.lastError) {
          self.activeSiteSupported(false);
          self.activeSiteHost("");
          self._activeSiteRawUrl = "";
          return;
        }
        var tab = tabs && tabs.length ? tabs[0] : null;
        var rawUrl = tab && tab.url ? tab.url : "";
        var info = window.ExtensityUrlRules.buildHostnamePattern(rawUrl);
        self._activeSiteRawUrl = rawUrl;
        self.activeSiteSupported(!!info.supported);
        self.activeSiteHost(info.canonicalHost || "");
      });
    };

    self.addActiveSiteToUrlRulesAction = function(item) {
      if (!self.addActiveSiteEnabled()) {
        return false;
      }
      var extensionId = item && typeof item.id === "function" ? item.id() : "";
      var deepLink = {
        source: "add_active_site",
        tab: "rules",
        tabUrl: self._activeSiteRawUrl
      };
      if (extensionId) {
        deepLink.extensionId = extensionId;
      }
      ExtensityApi.openDashboard({
        deepLink: deepLink
      }).catch(function(error) {
        self.error(error.message);
      }).finally(function() {
        window.close();
      });
      return false;
    };

    self.openChromeExtensions = function() {
      chrome.tabs.create({ url: "chrome://extensions" });
      window.close();
    };

    self.openDashboard = function() {
      self.performAction(ExtensityApi.openDashboard()).finally(function() {
        window.close();
      });
    };

    self.launchApp = function(app) {
      chrome.management.launchApp(app.id());
    };

    self.launchOptions = function(extension) {
      return ExtensityUtils.openTab(extension.optionsUrl());
    };

    self.isRowExpanded = function(extensionId) {
      return self.expandedExtensionId() === extensionId;
    };

    self.ensureExtensionMetadata = function(extension) {
      if (extension.metadataLoading() || extension.metadataFetchedAt()) {
        return Promise.resolve();
      }

      extension.metadataLoading(true);
      return ExtensityApi.getExtensionMetadata([extension.id()]).then(function(payload) {
        var metadata = payload.metadata && payload.metadata[extension.id()];
        if (metadata) {
          extension.applyMetadata(metadata);
          return;
        }
        extension.metadataLoading(false);
      }).catch(function(error) {
        extension.metadataLoading(false);
        throw error;
      });
    };

    self.toggleCompactRow = function(extension) {
      var nextId = self.isRowExpanded(extension.id()) ? null : extension.id();
      self.expandedExtensionId(nextId);
      if (nextId) {
        self.ensureExtensionMetadata(extension).catch(function(error) {
          self.error(error.message);
        });
      }
    };

    self.toggleTableRow = function(extension) {
      var nextId = self.isRowExpanded(extension.id()) ? null : extension.id();
      self.expandedExtensionId(nextId);
      if (nextId) {
        self.ensureExtensionMetadata(extension).catch(function(error) {
          self.error(error.message);
        });
      }
    };

    self.toggleCompactExtension = function(extension) {
      self.performAction(ExtensityApi.setExtensionState(extension.id(), !extension.status(), {
        source: "manual"
      }));
    };

    self.toggleCompactCheckbox = function(extension) {
      self.toggleCompactExtension(extension);
      return false;
    };

    self.openManagePage = function(extension) {
      return ExtensityUtils.openTab(ExtensityUtils.buildManageExtensionUrl(extension.id())).catch(function(error) {
        self.error(error.message);
      });
    };

    self.openPermissionsPage = function(extension) {
      return ExtensityUtils.openTab(ExtensityUtils.buildPermissionsPageUrl(extension.id())).catch(function() {
        return ExtensityUtils.openTab(ExtensityUtils.buildManageExtensionUrl(extension.id()));
      }).catch(function(error) {
        self.error(error.message);
      });
    };

    self.openChromeWebStore = function(extension) {
      if (!extension.storeLinkAvailable()) {
        return;
      }
      ExtensityUtils.openTab(extension.storeUrl()).catch(function(error) {
        self.error(error.message);
      });
    };

    self.canRemoveExtension = function(extension) {
      return extension.installType() !== "admin";
    };

    self.extensionMembershipMap = function(extension) {
      return self.extensionProfileMembership()[extension.id()] || {};
    };

    self.isExtensionInProfile = function(extension, profileName) {
      return !!self.extensionMembershipMap(extension)[profileName];
    };

    self.toggleExtensionProfileMembership = function(extension, profile) {
      if (!profile || profile.reserved()) {
        return false;
      }

      var shouldInclude = !self.isExtensionInProfile(extension, profile.name());
      self.performAction(ExtensityApi.updateExtensionProfileMembership(extension.id(), profile.name(), shouldInclude));
      return false;
    };

    self.openBrowserPinSettings = function(extension) {
      if (extension.isApp && extension.isApp()) {
        return false;
      }
      self.busy(true);
      self.error("");
      return ExtensityApi.pinExtensionToToolbar(extension.id()).then(function(payload) {
        if (payload && payload.result === "opened_fallback") {
          self.error("Couldn't pin automatically. Opened the browser details page so you can finish pinning there.");
        }
        return payload;
      }).catch(function(error) {
        self.error(error.message);
        return { result: "error" };
      }).finally(function() {
        self.busy(false);
      });
    };

    self.extensionMembershipButtonLabel = function(extension, profile) {
      return self.isExtensionInProfile(extension, profile.name()) ? "Remove" : "Add";
    };

    self.removeExtension = function(extension) {
      if (!self.canRemoveExtension(extension)) {
        return;
      }
      self.performAction(ExtensityApi.uninstallExtension(extension.id()));
    };

    self.toggleViewMode = function() {
      var nextViewMode = self.opts.viewMode() === "grid" ? "list" : "grid";
      self.performAction(ExtensityApi.saveOptions({ viewMode: nextViewMode }));
    };

    self.setSortMode = function(mode) {
      self.performAction(ExtensityApi.saveOptions({ sortMode: mode }));
    };

    self.setSortAlpha = function() { self.setSortMode("alpha"); };
    self.setSortFrequency = function() { self.setSortMode("frequency"); };
    self.setSortRecent = function() { self.setSortMode("recent"); };

    self.setProfile = function(profile) {
      return self.performAction(ExtensityApi.applyProfile(profile.name()));
    };

    self.toggleExtension = function(extension) {
      self.performAction(ExtensityApi.setExtensionState(extension.id(), !extension.status(), {
        source: "manual"
      }));
    };

    self.handleRowKeydown = function(item, event) {
      if (event.key === "ArrowDown") {
        focusSiblingRow(event.currentTarget, 1);
        event.preventDefault();
        return;
      }

      if (event.key === "ArrowUp") {
        focusSiblingRow(event.currentTarget, -1);
        event.preventDefault();
        return;
      }

      if (event.key !== " " && event.key !== "Enter") {
        return;
      }

      var target = event.target;
      var interactive = target && target.closest && target.closest("button, input, select, a");
      if (interactive && interactive !== event.currentTarget) {
        event.stopPropagation();
        return;
      }

      if (item.isApp && item.isApp()) {
        self.launchApp(item);
      } else {
        self.toggleExtension(item);
      }
      event.preventDefault();
    };

    self.handleProfileKeydown = function(profile, event) {
      if (event.key === "ArrowDown") {
        focusSiblingRow(event.currentTarget, 1);
        event.preventDefault();
        return;
      }

      if (event.key === "ArrowUp") {
        focusSiblingRow(event.currentTarget, -1);
        event.preventDefault();
        return;
      }

      if (event.key !== " " && event.key !== "Enter") {
        return;
      }

      event.preventDefault();
      if (event.repeat) {
        return;
      }

      var pillIndex = profilePills().indexOf(event.currentTarget);
      self.setProfile(profile).then(function() {
        // Applying a profile re-renders every pill, which drops focus to the body.
        var pill = profilePills()[pillIndex];
        if (pill && document.activeElement === document.body) {
          pill.focus();
        }
      });
    };

    self.handleCompactRowKeydown = function(item, event) {
      if (event.key === "ArrowDown") {
        focusSiblingRow(event.currentTarget, 1);
        event.preventDefault();
        return;
      }

      if (event.key === "ArrowUp") {
        focusSiblingRow(event.currentTarget, -1);
        event.preventDefault();
      }
    };

    self.handleTableRowKeydown = function(item, event) {
      if (event.key === "ArrowDown") {
        focusSiblingRow(event.currentTarget, 1);
        event.preventDefault();
        return;
      }

      if (event.key === "ArrowUp") {
        focusSiblingRow(event.currentTarget, -1);
        event.preventDefault();
        return;
      }

      if (event.key !== " " && event.key !== "Enter") {
        return;
      }

      var target = event.target;
      var interactive = target && target.closest && target.closest("button, input, select, a");
      if (interactive && interactive !== event.currentTarget) {
        return;
      }

      self.toggleTableRow(item);
      event.preventDefault();
    };

    self.filterProfile = function(profile) {
      if (!profile.reserved()) {
        return true;
      }
      return self.opts.showReserved() && profile.hasItems();
    };

    self.isFavoriteItem = function(item) {
      return typeof item.favorite === "function" && item.favorite();
    };

    self.sortExtensions = function(items) {
      function compareByName(left, right) {
        var leftName = left.displayName().toUpperCase();
        var rightName = right.displayName().toUpperCase();
        var nameCompare = leftName.localeCompare(rightName);
        if (nameCompare !== 0) {
          return nameCompare;
        }
        return left.id().localeCompare(right.id());
      }

      function compareByFrequency(left, right) {
        if (left.usageCount() !== right.usageCount()) {
          return right.usageCount() - left.usageCount();
        }
        return compareByName(left, right);
      }

      function compareByRecent(left, right) {
        if (left.lastUsed() !== right.lastUsed()) {
          return right.lastUsed() - left.lastUsed();
        }
        if (left.installedAt() !== right.installedAt()) {
          return right.installedAt() - left.installedAt();
        }
        return compareByName(left, right);
      }

      function favoriteBucketRank(item) {
        var favorite = typeof item.favorite === "function" && item.favorite();
        var enabled = !!item.status();

        if (!favorite && enabled) {
          return 0;
        }
        if (favorite && enabled) {
          return 1;
        }
        if (favorite) {
          return 2;
        }
        return 3;
      }

      return items.slice().sort(function(left, right) {
        var sortMode = self.opts.sortMode();
        var leftBucket = favoriteBucketRank(left);
        var rightBucket = favoriteBucketRank(right);

        if (leftBucket !== rightBucket) {
          return leftBucket - rightBucket;
        }

        if (sortMode === "recent") {
          return compareByRecent(left, right);
        }

        if (sortMode === "frequency") {
          return compareByFrequency(left, right);
        }

        return compareByName(left, right);
      });
    };

    self.listedExtensions = ko.computed(function() {
      return self.sortExtensions(self.exts.extensions().filter(function(extension) {
        return self.search.matchesExtension(extension) && !self.isFavoriteItem(extension);
      }));
    }).extend({ countable: null });

    self.listedApps = ko.computed(function() {
      return self.exts.apps().filter(function(app) {
        return self.search.matchesExtension(app) && !self.isFavoriteItem(app);
      }).sort(function(left, right) {
        return left.displayName().toUpperCase().localeCompare(right.displayName().toUpperCase());
      });
    }).extend({ countable: null });

    self.listedFavorites = ko.computed(function() {
      return self.sortExtensions(self.exts.items().filter(function(item) {
        return self.search.matchesExtension(item) && self.isFavoriteItem(item);
      }));
    }).extend({ countable: null });

    self.listedItems = ko.computed(function() {
      return self.sortExtensions(self.exts.items().filter(function(item) {
        return self.search.matchesExtension(item) && !self.isFavoriteItem(item);
      }));
    }).extend({ countable: null });

    self.listedFavoriteItems = ko.computed(function() {
      return self.listedItems().filter(function(item) {
        return typeof item.favorite === "function" && item.favorite();
      });
    }).extend({ countable: null });

    self.listedNonFavoriteItems = ko.computed(function() {
      return self.listedItems().filter(function(item) {
        return !(typeof item.favorite === "function" && item.favorite());
      });
    }).extend({ countable: null });

    self.listedProfiles = ko.computed(function() {
      return self.profiles.items().filter(self.filterProfile);
    }).extend({ countable: null });

    self.emptyItems = ko.pureComputed(function() {
      if (self.opts.groupApps()) {
        return self.listedApps.none() && self.listedExtensions.none();
      }
      return self.listedItems.none();
    });
  }

  _.defer(function() {
    var vm = new ExtensityViewModel();
    vm._popupBindingsReady = false;
    ko.bindingProvider.instance = new ko.secureBindingsProvider({});
    if (typeof ExtensityBrowserSync !== "undefined" && ExtensityBrowserSync.attachSyncRemoteUpdateListener) {
      ExtensityBrowserSync.attachSyncRemoteUpdateListener(function() {
        if (vm._popupBindingsReady) {
          vm.refresh();
        }
      });
    }

    ExtensityApi.getState().then(function(payload) {
      var state = payload && payload.state ? payload.state : null;
      mountPopupHeaderIfEnabled(state);
      mountPopupHeaderIfEnabled(state, vm);
      mountPopupSortToolbar(state);
      mountPopupSortToolbar(state, vm);
      ko.applyBindings(vm, document.body);
      vm._popupBindingsReady = true;
      markPopupBindingsReady();
      vm.refreshActiveSiteContext();

      if (state) {
        vm.applyState(state);
        return;
      }

      vm.refresh();
    }).catch(function() {
      mountPopupHeaderIfEnabled(null, vm);
      mountPopupSortToolbar(null, vm);
      ko.applyBindings(vm, document.body);
      vm._popupBindingsReady = true;
      markPopupBindingsReady();
      vm.refreshActiveSiteContext();
      vm.refresh();
    });
  });
});
