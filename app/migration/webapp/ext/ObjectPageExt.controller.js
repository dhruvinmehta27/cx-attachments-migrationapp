sap.ui.define([
  "sap/ui/core/mvc/ControllerExtension"
], function (ControllerExtension) {
  "use strict";

  var HOVER_OUTLINE = "2px dashed #0070f2";

  // Wire native OS file drag-and-drop onto the attachments table DOM. Dropped
  // files are handed to the Upload handler, which opens the document-type dialog.
  function wireDropZone(table) {
    var dom = table && table.getDomRef && table.getDomRef();
    if (!dom || dom.__attDndWired) return;
    dom.__attDndWired = true;

    var stop = function (e) { e.preventDefault(); e.stopPropagation(); };
    var hoverOn = function () { dom.style.outline = HOVER_OUTLINE; dom.style.outlineOffset = "-2px"; };
    var hoverOff = function () { dom.style.outline = ""; dom.style.outlineOffset = ""; };

    dom.addEventListener("dragenter", function (e) { stop(e); hoverOn(); });
    dom.addEventListener("dragover", function (e) { stop(e); if (e.dataTransfer) e.dataTransfer.dropEffect = "copy"; hoverOn(); });
    dom.addEventListener("dragleave", function (e) {
      // Only clear when the pointer actually leaves the table region.
      if (!dom.contains(e.relatedTarget)) hoverOff();
    });
    dom.addEventListener("drop", function (e) {
      stop(e); hoverOff();
      var files = (e.dataTransfer && e.dataTransfer.files) ? Array.prototype.slice.call(e.dataTransfer.files) : [];
      if (!files.length) return;
      sap.ui.require(["cx/migration/attachments/ext/UploadAttachment"], function (Upload) {
        try { Upload.onDrop(files); } catch (err) { /* ignore */ }
      });
    });
  }

  function wireAll() {
    try {
      sap.ui.core.Element.registry.forEach(function (el) {
        if (el.isA && el.isA("sap.ui.mdc.Table") && /attachments::LineItem$/.test(el.getId())) {
          wireDropZone(el);
        }
      });
    } catch (e) { /* ignore */ }
  }

  return ControllerExtension.extend("cx.migration.attachments.ext.ObjectPageExt", {
    // The attachments table renders lazily; try a few times after the page draws.
    onAfterRendering: function () {
      [0, 500, 1500].forEach(function (d) { setTimeout(wireAll, d); });
    }
  });
});
