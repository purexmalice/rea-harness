(function () {
  "use strict";
  var API = "/api/cart";
  function addToCart(id, qty) {
    return fetch(API + "/add", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: id, qty: qty })
    });
  }
  window.demoCart = { add: addToCart };
})();
