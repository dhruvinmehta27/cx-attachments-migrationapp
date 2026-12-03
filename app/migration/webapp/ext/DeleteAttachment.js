sap.ui.define([
  "sap/m/MessageToast",
  "sap/m/MessageBox",
  "sap/m/Dialog",
  "sap/m/Button",
  "sap/m/Text",
  "sap/m/ProgressIndicator",
  "sap/m/VBox"
], function (MessageToast, MessageBox, Dialog, Button, Text, ProgressIndicator, VBox) {
  "use strict";

  // Locate the attachments MDC table.
  function attachmentsTable() {
    var found = null;
    sap.ui.core.Element.registry.forEach(function (el) {
      if (found) return;
      if (el.isA && el.isA("sap.ui.mdc.Table") && /attachments::LineItem$/.test(el.getId())) found = el;
    });
    return found;
  }

  // Re-read the attachments list by refreshing the MDC table's row binding.
  function refreshAttachments() {
    try {
      var t = attachmentsTable();
      var rb = t && t.getRowBinding && t.getRowBinding();
      if (rb) { rb.refresh(); return true; }
    } catch (e) { /* ignore */ }
    return false;
  }

  function deleteOne(ctx) {
    return ctx.getModel().bindContext("MigrationService.deleteAttachment(...)", ctx).invoke();
  }

  // Delete the given attachment contexts sequentially with a progress bar.
  function runDelete(table, contexts) {
    var total = contexts.length;
    var oProg = new ProgressIndicator({
      width: "100%", percentValue: 0, displayValue: "0 / " + total + " (0%)", showValue: true, state: "Information"
    });
    var oStatus = new Text({ text: "Starting deletion…" });
    var oClose = new Button({ text: "Close", visible: false, press: function () { oDialog.close(); } });
    var oDialog = new Dialog({
      title: "Deleting " + total + " attachment" + (total === 1 ? "" : "s"),
      contentWidth: "30rem",
      escapeHandler: function (o) { if (oClose.getVisible()) { o.resolve(); } else { o.reject(); } },
      content: [ new VBox({ items: [oStatus, oProg] }).addStyleClass("sapUiContentPadding") ],
      endButton: oClose,
      afterClose: function () { oDialog.destroy(); }
    });
    oDialog.open();

    var finished = 0;
    var failures = [];
    function tick() {
      var pct = Math.round(finished / total * 100);
      oProg.setPercentValue(pct);
      oProg.setDisplayValue(finished + " / " + total + " (" + pct + "%)");
    }

    contexts.reduce(function (p, ctx, i) {
      return p.then(function () {
        var name = ctx.getProperty("fileName") || "attachment " + (i + 1);
        oStatus.setText("Deleting " + (i + 1) + " of " + total + ": " + name);
        return deleteOne(ctx).then(
          function () { finished++; tick(); },
          function (e) { failures.push({ name: name, error: (e && e.message) || "unknown error" }); finished++; tick(); }
        );
      });
    }, Promise.resolve()).then(function () {
      var ok = total - failures.length;
      try { if (table.clearSelection) table.clearSelection(); } catch (e) { /* ignore */ }
      refreshAttachments();
      setTimeout(refreshAttachments, 800);
      if (failures.length) {
        oProg.setState("Warning");
        oStatus.setText(ok + " deleted, " + failures.length + " failed.");
        oClose.setVisible(true);
        MessageBox.warning(
          ok + " of " + total + " deleted.\n\nFailed:\n" +
          failures.map(function (f) { return "• " + f.name + ": " + f.error; }).join("\n")
        );
      } else {
        oProg.setState("Success");
        oStatus.setText("All " + total + " attachment" + (total === 1 ? "" : "s") + " deleted.");
        MessageToast.show(total + " attachment" + (total === 1 ? "" : "s") + " deleted.");
        setTimeout(function () { oDialog.close(); }, 900);
      }
    });
  }

  return {
    /** Delete the selected attachment(s) from C4C, then refresh the table. */
    onDelete: function () {
      var t = attachmentsTable();
      var contexts = (t && t.getSelectedContexts && t.getSelectedContexts()) || [];
      if (!contexts.length) {
        MessageBox.information("Select one or more attachments to delete.");
        return;
      }
      var msg = contexts.length === 1
        ? "Delete “" + (contexts[0].getProperty("fileName") || "this attachment") + "”?"
        : "Delete " + contexts.length + " attachments?";

      MessageBox.confirm(msg + " This removes them from C4C and cannot be undone.", {
        title: "Delete Attachment" + (contexts.length === 1 ? "" : "s"),
        icon: MessageBox.Icon.WARNING,
        actions: [MessageBox.Action.DELETE, MessageBox.Action.CANCEL],
        emphasizedAction: MessageBox.Action.DELETE,
        onClose: function (action) {
          if (action !== MessageBox.Action.DELETE) return;
          runDelete(t, contexts);
        }
      });
    }
  };
});
