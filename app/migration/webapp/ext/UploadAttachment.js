sap.ui.define([
  "sap/m/MessageToast",
  "sap/m/MessageBox",
  "sap/m/Dialog",
  "sap/m/Button",
  "sap/m/Table",
  "sap/m/Column",
  "sap/m/ColumnListItem",
  "sap/m/Text",
  "sap/m/Label",
  "sap/m/ComboBox",
  "sap/m/ProgressIndicator",
  "sap/m/VBox",
  "sap/ui/core/ListItem",
  "sap/ui/model/json/JSONModel"
], function (MessageToast, MessageBox, Dialog, Button, Table, Column, ColumnListItem, Text, Label, ComboBox, ProgressIndicator, VBox, ListItem, JSONModel) {
  "use strict";

  // Find the owning account context (the Accounts key is `ObjectID as ID`).
  function findAccount(args) {
    for (var i = 0; i < args.length; i++) {
      var a = args[i];
      if (a && typeof a.getSource === "function") {
        var c = a.getSource();
        while (c) {
          if (typeof c.getBindingContext === "function") {
            var bc = c.getBindingContext();
            if (bc && (bc.getProperty("ID") || bc.getProperty("ObjectID"))) return bc;
          }
          c = c.getParent && c.getParent();
        }
      }
      if (a && typeof a.getProperty === "function" && (a.getProperty("ID") || a.getProperty("ObjectID"))) return a;
    }
    return null;
  }

  // Re-read the attachments list by refreshing the MDC table's row binding.
  function refresh() {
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

  // Load the C4C document type codes once (shipped as a static JSON with the app).
  var _typesPromise;
  function loadTypes() {
    if (!_typesPromise) {
      var url = sap.ui.require.toUrl("cx/migration/attachments/ext/typeCodes.json");
      _typesPromise = fetch(url)
        .then(function (r) { return r.json(); })
        .catch(function () { return [{ code: "10001", desc: "Standard Attachment" }]; });
    }
    return _typesPromise;
  }

  // Approuter CSRF token, reused for the POST uploads. No-op locally.
  function csrfToken() {
    return fetch("/migration/", { headers: { "x-csrf-token": "fetch" }, credentials: "include" })
      .then(function (r) { return r.headers.get("x-csrf-token") || ""; })
      .catch(function () { return ""; });
  }

  // XHR (not fetch) so we get byte-level upload progress per file.
  function uploadOne(accountId, file, token, typeCode, onProgress) {
    return new Promise(function (resolve, reject) {
      var xhr = new XMLHttpRequest();
      xhr.open("POST", "/migration/upload/account/" + encodeURIComponent(accountId));
      xhr.withCredentials = true;
      xhr.setRequestHeader("x-csrf-token", token || "");
      xhr.setRequestHeader("x-file-name", encodeURIComponent(file.name));
      xhr.setRequestHeader("x-type-code", typeCode || "");
      xhr.setRequestHeader("Content-Type", file.type || "application/octet-stream");
      if (xhr.upload && onProgress) {
        xhr.upload.onprogress = function (e) { if (e.lengthComputable) onProgress(e.loaded, e.total); };
      }
      xhr.onload = function () {
        if (xhr.status >= 200 && xhr.status < 300) { resolve(); return; }
        var msg;
        try { msg = JSON.parse(xhr.responseText).error; } catch (e) { /* ignore */ }
        reject(new Error(msg || ("HTTP " + xhr.status)));
      };
      xhr.onerror = function () { reject(new Error("Network error")); };
      xhr.send(file);
    });
  }

  function doUpload(rows, files, accountId) {
    var total = files.length;
    var oProg = new ProgressIndicator({
      width: "100%",
      percentValue: 0,
      displayValue: "0 / " + total + " (0%)",
      showValue: true,
      state: "Information"
    });
    var oStatus = new Text({ text: "Starting upload…" });
    var oClose = new Button({
      text: "Close",
      visible: false,
      press: function () { oDialog.close(); }
    });
    var oDialog = new Dialog({
      title: "Uploading " + total + " file" + (total === 1 ? "" : "s"),
      contentWidth: "30rem",
      // Block closing (incl. Esc) while the upload is still running.
      escapeHandler: function (o) { if (oClose.getVisible()) { o.resolve(); } else { o.reject(); } },
      content: [ new VBox({ items: [oStatus, oProg] }).addStyleClass("sapUiContentPadding") ],
      endButton: oClose,
      afterClose: function () { oDialog.destroy(); }
    });
    oDialog.open();

    var finished = 0;
    var failures = [];
    // The time per file is dominated by the server-side C4C insert, which gives
    // no sub-step progress, and byte-upload finishes almost instantly. So each
    // file owns a band of the bar [i/total .. (i+1)/total]; while that file is
    // being processed we creep gradually through its band (never reaching the
    // band end), then snap to the band end the moment the server confirms it.
    var timer = null;
    function setPct(p) {
      p = Math.max(0, Math.min(100, p));
      oProg.setPercentValue(p);
      oProg.setDisplayValue(Math.round(p) + "%  (" + finished + " / " + total + " files)");
    }
    function creep(startPct, capPct) {
      if (timer) { clearInterval(timer); }
      var cur = startPct;
      setPct(cur);
      timer = setInterval(function () {
        if (cur < capPct) {
          cur += Math.max(0.4, (capPct - cur) * 0.06); // fast at first, easing toward the cap
          if (cur > capPct) cur = capPct;
          setPct(cur);
        }
      }, 150);
    }
    function stopCreep() { if (timer) { clearInterval(timer); timer = null; } }

    csrfToken().then(function (token) {
      // Sequential — gentle on C4C and keeps each upload attributable.
      return files.reduce(function (p, file, i) {
        return p.then(function () {
          oStatus.setText("Uploading " + (i + 1) + " of " + total + ": " + file.name);
          var bandStart = i / total * 100;
          var bandEnd = (i + 1) / total * 100;
          creep(bandStart, bandEnd - Math.min(3, (bandEnd - bandStart) * 0.4));
          return uploadOne(accountId, file, token, rows[i].typeCode)
            // One retry with a fresh CSRF token - covers transient C4C hiccups
            // and a token that lapsed partway through a large batch.
            .catch(function () {
              return csrfToken().then(function (t2) { return uploadOne(accountId, file, t2, rows[i].typeCode); });
            })
            .then(
              function () { /* ok */ },
              function (e) { failures.push({ name: file.name, error: (e && e.message) || "unknown error" }); }
            )
            .then(function () { finished = i + 1; stopCreep(); setPct(finished / total * 100); });
        });
      }, Promise.resolve()).then(function () {
        stopCreep();
        var ok = total - failures.length;
        refresh();
        setTimeout(refresh, 2500);
        if (failures.length) {
          oProg.setState("Warning");
          oStatus.setText(ok + " uploaded, " + failures.length + " failed.");
          oClose.setVisible(true);
          MessageBox.warning(
            ok + " of " + total + " uploaded.\n\nFailed:\n" +
            failures.map(function (f) { return "• " + f.name + ": " + f.error; }).join("\n")
          );
        } else {
          oProg.setState("Success");
          oStatus.setText("All " + total + " file" + (total === 1 ? "" : "s") + " uploaded.");
          MessageToast.show(total + " file" + (total === 1 ? "" : "s") + " uploaded.");
          setTimeout(function () { oDialog.close(); }, 900);
        }
      });
    }).catch(function (e) {
      stopCreep();
      oClose.setVisible(true);
      oProg.setState("Error");
      oStatus.setText("Upload failed: " + ((e && e.message) || "unknown error"));
    });
  }

  // Dialog listing the chosen files, each with a searchable document-type picker,
  // so the user assigns the correct C4C type before the upload runs.
  function openTypeDialog(files, accountId) {
    loadTypes().then(function (types) {
      var oModel = new JSONModel({
        types: types,
        files: files.map(function (f) { return { name: f.name, typeCode: "10001" }; })
      });

      var oTable = new Table({ inset: false, growing: false });
      oTable.addColumn(new Column({ header: new Label({ text: "File" }) }));
      oTable.addColumn(new Column({ header: new Label({ text: "Document Type" }), width: "24rem" }));
      oTable.bindItems({
        path: "/files",
        template: new ColumnListItem({
          vAlign: "Middle",
          cells: [
            new Text({ text: "{name}" }),
            new ComboBox({
              width: "24rem",
              selectedKey: "{typeCode}",
              showSecondaryValues: true,
              filterSecondaryValues: true,
              items: {
                path: "/types",
                template: new ListItem({ key: "{code}", text: "{desc}", additionalText: "{code}" })
              }
            })
          ]
        })
      });

      var oDialog = new Dialog({
        title: "Upload " + files.length + " file" + (files.length === 1 ? "" : "s"),
        contentWidth: "46rem",
        draggable: true,
        resizable: true,
        content: [oTable],
        beginButton: new Button({
          text: "Upload",
          type: "Emphasized",
          press: function () {
            var rows = oModel.getProperty("/files");
            if (rows.some(function (r) { return !r.typeCode; })) {
              MessageBox.warning("Please pick a document type for every file.");
              return;
            }
            oDialog.close();
            doUpload(rows, files, accountId);
          }
        }),
        endButton: new Button({ text: "Cancel", press: function () { oDialog.close(); } }),
        afterClose: function () { oDialog.destroy(); }
      });
      oDialog.setModel(oModel);
      oDialog.addStyleClass("sapUiContentPadding");
      oDialog.open();
    });
  }

  // Resolve the account id from the attachments table's binding context (used by
  // the drag-and-drop entry point, which has no action event to walk up from).
  function accountIdFromTable() {
    var id = null;
    sap.ui.core.Element.registry.forEach(function (el) {
      if (id) return;
      if (el.isA && el.isA("sap.ui.mdc.Table") && /attachments::LineItem$/.test(el.getId())) {
        var ctx = el.getBindingContext && el.getBindingContext();
        if (ctx) id = ctx.getProperty("ID") || ctx.getProperty("ObjectID");
      }
    });
    return id;
  }

  return {
    /** Pick files, let the user set each file's document type, then upload. */
    onUpload: function () {
      var account = findAccount(arguments);
      var accountId = account && (account.getProperty("ID") || account.getProperty("ObjectID"));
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
        openTypeDialog(files, accountId);
      };

      input.click();
    },

    /** Entry point for files dropped onto the attachments table (drag & drop). */
    onDrop: function (files) {
      var list = Array.prototype.slice.call(files || []);
      if (!list.length) return;
      var accountId = accountIdFromTable();
      if (!accountId) {
        MessageBox.error("Could not determine the account to upload to.");
        return;
      }
      openTypeDialog(list, accountId);
    }
  };
});
