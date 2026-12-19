package test_fla {
  import flash.display.MovieClip;
  import flash.display.Loader;
  import flash.events.Event;
  import flash.external.ExternalInterface;
  import flash.net.URLRequest;
  import flash.system.ApplicationDomain;
  import flash.system.LoaderContext;

  // 用独立子影片模拟旧游戏的 Loader，验证实际发布的 AGI1 桥。
  public dynamic class MainTimeline extends MovieClip {
    private var loader:Loader = new Loader();
    private var bridge:Object;
    private var results:Array = [];
    private var kind:String = "agi1";

    public function MainTimeline() {
      if (ExternalInterface.available) {
        ExternalInterface.addCallback("bridgeReady", function():Boolean { return bridge != null; });
        ExternalInterface.addCallback("bridgeInit", initBridge);
        ExternalInterface.addCallback("bridgeLoginState", loginState);
        ExternalInterface.addCallback("bridgeShowLogin", function():void {
          bridge.showLogin(function(result:Object):void { results.push(result); });
        });
        ExternalInterface.addCallback("bridgeRead", function():void {
          var callback:Function = function(result:Object):void { results.push(result); };
          if(kind == "agi1") bridge.retrieveUserData(callback, "dataonline0");
          else if(kind == "agi2") {
            var api:Object = bridge["eightbitgo"];
            api["read"]("slot1", callback);
          } else bridge["setDataHandler"](function(value:Object):void { results.push({value:value}); });
        });
        ExternalInterface.addCallback("bridgeWrite", function(value:int):void {
          var callback:Function = function(result:Object):void { results.push(result); };
          if(kind == "agi1") {
            bridge.submitUserData("profileonline0", {value:value}, callback);
            bridge.submitUserData("dataonline0", {value:value}, callback);
          } else if(kind == "agi2") {
            var api:Object = bridge["eightbitgo"];
            api["write"]("slot1", {value:value}, callback);
          } else bridge["save"]({value:value});
        });
        ExternalInterface.addCallback("bridgeResults", function():String { return JSON.stringify(results); });
      }
      // 桥与主影片使用不同的文档类域，和游戏加载独立 SDK 的情况一致。
      kind = String(loaderInfo.parameters.bridge_kind || "agi1");
      if(kind == "banana") addChild(loader);
      loader.contentLoaderInfo.addEventListener(Event.COMPLETE, onLoaded);
      var endpoint:String = String(loaderInfo.parameters.eightbitgo_save_endpoint);
      loader.load(new URLRequest("/bridge/" + kind + ".swf?eightbitgo_save_endpoint=" + encodeURIComponent(endpoint) +
        "&eightbitgo_save_mode=guest&eightbitgo_agi_game_key=infect-2&eightbitgo_login_callback=__testFlashLogin"),
        new LoaderContext(false, new ApplicationDomain(null)));
    }

    private function onLoaded(event:Event):void {
      loader.contentLoaderInfo.removeEventListener(Event.COMPLETE, onLoaded);
      bridge = loader.content;
      if(kind == "banana") {
        bridge.addEventListener("save ok", function(event:Event):void { results.push({success:true}); });
        bridge.addEventListener("save error", function(event:Event):void { results.push({success:false}); });
      }
    }

    private function initBridge():void {
      if(kind == "agi1") bridge["init"]("", "infect-2");
      else if(kind == "agi2") bridge["connect"]({stage:stage});
    }

    private function loginState():Boolean {
      if(bridge == null) return false;
      if(kind == "agi1") return bridge.isLoggedIn();
      if(kind == "agi2") {
        var api:Object = bridge["eightbitgo"];
        return api["isLoggedIn"]();
      }
      return String(bridge["getUserID"]()).length > 0;
    }
  }
}
