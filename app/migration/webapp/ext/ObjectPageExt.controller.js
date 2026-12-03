sap.ui.define([
  "sap/ui/core/mvc/ControllerExtension"
], function (ControllerExtension) {
  "use strict";

  var HOVER_OUTLINE = "2px dashed #0070f2";

  // Walk up from an event target to the attachments MDC table container, if the
  // pointer is over it. Returns the table DOM element or null.
  function attachmentsTableUnder(target) {
    var el = target;
    while (el && el.nodeType === 1) {
      if (el.classList && el.classList.contains("sapUiMdcTable") && /attachments::LineItem/.test(el.id || "")) {
        return el;
      }
      el = el.parentElement;
    }
    return null;
  }

  // Wire OS file drag-and-drop once, at document level (capture phase), so it
  // works no matter when the lazily-rendered attachments table appears.
  function wireOnce() {
    if (window.__attDndWired) return;
    window.__attDndWired = true;

    document.addEventListener("dragover", function (e) {
      var t = attachmentsTableUnder(e.target);
      if (!t) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
      t.style.outline = HOVER_OUTLINE;
      t.style.outlineOffset = "-2px";
    }, true);

    document.addEventListener("dragleave", function (e) {
      var t = attachmentsTableUnder(e.target);
      if (t && !t.contains(e.relatedTarget)) { t.style.outline = ""; t.style.outlineOffset = ""; }
    }, true);

    document.addEventListener("drop", function (e) {
      var t = attachmentsTableUnder(e.target);
      if (!t) return;
      e.preventDefault();
      t.style.outline = ""; t.style.outlineOffset = "";
      var files = (e.dataTransfer && e.dataTransfer.files) ? Array.prototype.slice.call(e.dataTransfer.files) : [];
      if (!files.length) return;
      sap.ui.require(["cx/migration/attachments/ext/UploadAttachment"], function (Upload) {
        try { Upload.onDrop(files); } catch (err) { /* ignore */ }
      });
    }, true);
  }

  // Wire immediately when this module is loaded by FE - the extension lifecycle
  // hooks (onInit/onAfterRendering) are not reliably invoked in this setup, and
  // the document-level handler needs no controller instance anyway.
  wireOnce();

  return ControllerExtension.extend("cx.migration.attachments.ext.ObjectPageExt", {
    onInit: function () { wireOnce(); },
    onAfterRendering: function () { wireOnce(); }
  });
});
