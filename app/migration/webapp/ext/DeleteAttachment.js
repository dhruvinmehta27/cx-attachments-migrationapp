sap.ui.define([
  "sap/m/MessageToast",
  "sap/m/MessageBox",
  "sap/m/BusyDialog"
], function (MessageToast, MessageBox, BusyDialog) {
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

  // Re-read the attachments list. Refreshing the MDC table's row binding is the
  // one method verified to actually re-fetch this navigation-backed list.
  function refreshAttachments() {
    try {
      var t = attachmentsTable();
      var rb = t && t.getRowBinding && t.getRowBinding();
      if (rb) { rb.refresh(); return true; }
    } catch (e) { /* ignore */ }
    return false;
  }

  function deleteOne(ctx) {
    var oAction = ctx.getModel().bindContext("MigrationService.deleteAttachment(...)", ctx);
    return oAction.invoke();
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

          var oBusy = new BusyDialog({ text: "Deleting " + contexts.length + " attachment(s)…" });
          oBusy.open();
          var done = 0, failed = 0;
          // Sequential - gentle on C4C.
          contexts.reduce(function (p, ctx) {
            return p.then(function () {
              return deleteOne(ctx).then(function () { done++; }, function () { failed++; });
            });
          }, Promise.resolve()).then(function () {
            oBusy.close(); oBusy.destroy();
            try { if (t.clearSelection) t.clearSelection(); } catch (e) { /* ignore */ }
            refreshAttachments();
            setTimeout(refreshAttachments, 800);
            if (failed) MessageBox.warning(done + " deleted, " + failed + " failed.");
            else MessageToast.show(done + " attachment" + (done === 1 ? "" : "s") + " deleted.");
          });
        }
      });
    }
  };
});
