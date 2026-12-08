(self.webpackChunkdemo = self.webpackChunkdemo || []).push([
  [101],
  {
    1: function (module, exports) {
      module.exports = function greet(name) {
        return "hello " + name;
      };
    },
    2: function (module, exports, require) {
      var greet = require(1);
      document.title = greet("demo");
    }
  }
]);
