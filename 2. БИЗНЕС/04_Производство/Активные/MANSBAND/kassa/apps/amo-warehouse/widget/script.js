define([], function () {
  'use strict';
  function WarehouseWidget() {
    var widget = this;
    var frame;
    function openWarehouse() {
      var container = document.getElementById(widget.get_settings().widget_code);
      if (!container) return;
      var card = APP.isCard() && APP.data.current_card;
      var leadId = card && Number(card.id);
      if (location.hostname !== 'mansband.amocrm.ru' || APP.getBaseEntity() !== 'leads' || leadId !== 62415782) {
        container.textContent = widget.i18n('pilot').other_card;
        return;
      }
      if (frame && frame.parentNode === container) return;
      frame = document.createElement('iframe');
      frame.title = widget.i18n('widget').name;
      frame.src = 'https://mansband-kassa.ru/warehouse.html?lead=' + leadId;
      frame.referrerPolicy = 'strict-origin-when-cross-origin';
      frame.setAttribute('style','display:block;width:100%;height:min(78vh,850px);min-height:440px;border:0');
      container.replaceChildren(frame);
    }
    this.callbacks = {
      render: function () { return true; },
      init: function () { return true; },
      bind_actions: function () { return true; },
      settings: function () { return true; },
      onSave: function () { return true; },
      loadPreloadedData: function () {
        openWarehouse();
        return Promise.resolve({});
      },
      loadElements: function () { return Promise.resolve([]); },
      searchDataInCard: function () { return Promise.resolve([]); },
      linkCard: function () { return Promise.resolve(); },
      destroy: function () {
        if (frame) frame.remove();
        frame = null;
      }
    };
  }
  return WarehouseWidget;
});
