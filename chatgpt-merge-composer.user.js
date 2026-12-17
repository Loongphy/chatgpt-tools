// ==UserScript==
// @name         ChatGPT Merged Composer — remove merged-composer RBAC gate
// @namespace    https://loongphy.com
// @version      1.0.0
// @description  Enable the merged Chat/Work composer on workspaces where the backend already ships the merge layer (Statsig 3040264819) but the workspace permission chatgpt.workspace.feature.merged-composer.access was never delivered. Locally satisfies only that capability check; nothing is written to the server.
// @author       Loongphy
// @license      PolyForm-Noncommercial-1.0.0; https://polyformproject.org/licenses/noncommercial/1.0.0/
// @match        https://chatgpt.com/*
// @match        https://chat.openai.com/*
// @grant        none
// @run-at       document-start
// @noframes
// ==/UserScript==

/*
  Background (verified 2026-12-16 on 25605095... build, codex-web):

  The front end's merged-composer capability is:

    capability("chatgpt.merged-composer")
      -> requiredRbacPermissions: ["chatgpt.workspace.feature.merged-composer.access"]
      -> vw1R.a: permissions.includes(every required permission)

  The workspace's /backend-api/accounts/{id}/settings returns 154 permissions but
  NOT that one, so the capability is denied. There IS an admin toggle for it:
  admin.openai.com/workspace/{id}/permissions -> Chat -> "Unified Chat and Work
  preview" (Beta), DOM id workspace-permission-merged-composer, currently OFF.
  Turning that on server-side is the clean fix; this script is only a local
  bypass for when you cannot/do not want to change workspace-wide permissions.
  Meanwhile Statsig layer 3040264819 is already GA-true server-side
  (merged_picker etc. = true), so the ONLY thing holding back the merged UI
  in the local client is this capability result.

  This patch makes that single permission check succeed. It does not fabricate
  other permissions, does not touch Statsig, and does not call any API.

  Effect after reload: the old "Composer mode" Chat/Work toggle disappears and
  the composer gets data-merged-composer-mode="work"|"chat". The initial mode
  still comes from the normal cookie/localStorage state — in particular, if
  oai-tpp-model-settings.lastUsedModelSlug is a -wm slug the merged composer
  opens in Work mode. Clear/change that cookie first if you want Chat mode.
*/

(function () {
  "use strict";

  var PERMISSION = "chatgpt.workspace.feature.merged-composer.access";
  var FLAG = "__cgptMergedComposerRbacBypass";

  // The capability evaluator (chunk 505159, module vw1R) does
  //   workspaceSettings.permissions.every(p => permissions.includes(p))
  // where permissions is the required-RBAC array. Serving `true` for exactly
  // this one string is enough and leaves every other check untouched.
  var originalIncludes = Array.prototype.includes;
  if (!originalIncludes[FLAG]) {
    var patchedIncludes = function (searchElement) {
      if (searchElement === PERMISSION) return true;
      return originalIncludes.apply(this, arguments);
    };
    patchedIncludes[FLAG] = true;
    Array.prototype.includes = patchedIncludes;
  }

  // Future builds may switch the permission lookup to a Set; cover that too,
  // again only for this one exact string.
  if (typeof Set !== "undefined" && Set.prototype && Set.prototype.has) {
    var originalHas = Set.prototype.has;
    if (!originalHas[FLAG]) {
      var patchedHas = function (value) {
        if (value === PERMISSION) return true;
        return originalHas.apply(this, arguments);
      };
      patchedHas[FLAG] = true;
      Set.prototype.has = patchedHas;
    }
  }
})();
