sap.ui.define([
  "sap/m/MessageToast",
  "sap/m/MessageBox",
  "sap/m/BusyDialog"
], function (MessageToast, MessageBox, BusyDialog) {
  "use strict";

  // From whatever the Fiori elements runtime hands the custom-action handler,
  // find the attachments table (to refresh after upload) and the owning account
  // context (the table on the Object Page is bound with the account as its
  // binding context; the Accounts key is `ObjectID as ID`).
  function findTableAndAccount(args) {
    for (var i = 0; i < args.length; i++) {
      var a = args[i];
      if (a && typeof a.getSource === "function") {
        var c = a.getSource(), table = null, account = null;
        while (c) {
          if (!table && typeof c.getBinding === "function" && (c.getBinding("items") || c.getBinding("rows"))) table = c;
          if (!account && typeof c.getBindingContext === "function") {
            var bc = c.getBindingContext();
            if (bc && (bc.getProperty("ID") || bc.getProperty("ObjectID"))) account = bc;
          }
          c = c.getParent && c.getParent();
        }
        if (table || account) return { table: table, account: account };
      }
      if (a && typeof a.getProperty === "function" && (a.getProperty("ID") || a.getProperty("ObjectID"))) {
        return { table: null, account: a };
      }
    }
    return { table: null, account: null };
  }

  // Approuter CSRF token (reused for the POST uploads). No-op locally.
  function csrfToken() {
    return fetch("/migration/", { headers: { "x-csrf-token": "fetch" }, credentials: "include" })
      .then(function (r) { return r.headers.get("x-csrf-token") || ""; })
      .catch(function () { return ""; });
  }

  function uploadOne(accountId, file, token) {
    return fetch("/migration/upload/account/" + encodeURIComponent(accountId), {
      method: "POST",
      credentials: "include",
      headers: {
        "x-csrf-token": token,
        "x-file-name": encodeURIComponent(file.name),
        "Content-Type": file.type || "application/octet-stream"
      },
      body: file
    }).then(function (r) {
      if (r.ok) return r.json();
      return r.json().then(
        function (j) { throw new Error((j && j.error) || ("HTTP " + r.status)); },
        function () { throw new Error("HTTP " + r.status); }
      );
    });
  }

  function refresh() {
    // Re-read the attachments list by refreshing the MDC table's row binding.
    // This is the one method verified to actually re-fetch (requestSideEffects
    // on the page context does not reliably refresh this navigation table).
    try {
      var done = false;
      sap.ui.core.Element.registry.forEach(function (el) {
        if (done) return;
        if (el.isA && el.isA("sap.ui.mdc.Table") && /attachments::LineItem$/.test(el.getId())) {
          var rb = el.getRowBinding && el.getRowBinding();
          if (rb) { rb.refresh(); done = true; }
        }
      });
      return done;
    } catch (e) { return false; }
  }

  return {
    /** Upload one or more files as attachments of the current account. */
    onUpload: function () {
      var found = findTableAndAccount(arguments);
      var accountId = found.account && (found.account.getProperty("ID") || found.account.getProperty("ObjectID"));
      if (!accountId) {
        MessageBox.error("Could not determine the account to upload to.");
        return;
      }

      var input = document.createElement("input");
      input.type = "file";
      input.multiple = true;
      input.style.display = "none";
      document.body.appendChild(input);

      input.onchange = function () {
        var files = Array.prototype.slice.call(input.files || []);
        input.remove();
        if (!files.length) return;

        var oBusy = new BusyDialog({ text: "Uploading " + files.length + " file(s)…" });
        oBusy.open();

        csrfToken().then(function (token) {
          var done = 0, failed = 0;
          // Sequential — gentle on C4C and keeps each upload attributable.
          return files.reduce(function (p, file) {
            return p.then(function () {
              return uploadOne(accountId, file, token).then(function () { done++; }, function () { failed++; });
            });
          }, Promise.resolve()).then(function () {
            oBusy.close(); oBusy.destroy();
            // Refresh now, and again shortly after - C4C can take a moment to
            // make a just-uploaded attachment queryable.
            refresh();
            setTimeout(refresh, 2500);
            if (failed) MessageBox.warning(done + " uploaded, " + failed + " failed.");
            else MessageToast.show(done + " file" + (done === 1 ? "" : "s") + " uploaded.");
          });
        }).catch(function (e) {
          oBusy.close(); oBusy.destroy();
          MessageBox.error("Upload failed: " + e.message);
        });
      };

      input.click();
    }
  };
});
