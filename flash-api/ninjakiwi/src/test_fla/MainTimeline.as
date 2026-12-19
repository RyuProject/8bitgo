package test_fla
{
   import flash.display.MovieClip;
   import flash.events.Event;
   import flash.events.IOErrorEvent;
   import flash.events.SecurityErrorEvent;
   import flash.events.TimerEvent;
   import flash.external.ExternalInterface;
   import flash.net.URLLoader;
   import flash.net.URLLoaderDataFormat;
   import flash.net.URLRequest;
   import flash.net.URLRequestMethod;
   import flash.utils.setTimeout;
   import flash.utils.Timer;

   /**
    * SAS3 所依赖的 Banana.swf 最小兼容层。
    *
    * 原版 Banana 只是一个可动态调用的方法集合；SAS3 自己负责登录提示、游客 SharedObject
    * 和存档迁移。旧 mynK 网关退役后，继续代理原文件只会让玩家把账号信息送进 500 接口，
    * 所以这里保留游戏真正使用的接口与冒泡事件，把身份和主进度改接 8BitGo 短期会话。
    */
   public dynamic class MainTimeline extends MovieClip
   {
      private static const SAVE_KEY:String = "slot1";

      private var endpoint:String = "";
      private var sessionToken:String = "";
      private var username:String = "";
      private var saveMode:String = "";
      private var loginCallback:String = "";
      private var loggedIn:Boolean = false;
      /** 读档失败时本局禁止写云端，避免把暂时读不到的旧档覆盖成游客档。 */
      private var cloudReady:Boolean = false;
      private var dataHandler:Function = null;
      private var revision:Number = 0;
      private var opCounter:int = 0;
      private var loginPromptSent:Boolean = false;
      /** 同一槽的读写按顺序完成，避免快速保存时旧请求最后到达。 */
      private var writes:Array = [];
      private var busy:Boolean = false;
      private var pendingRead:Boolean = false;
      private var readGeneration:int = 0;
      private var sessionGeneration:int = 0;
      private static const MAX_WRITES:int = 12;

      public function MainTimeline()
      {
         super();
         if(stage) this.startup();
         else addEventListener(Event.ADDED_TO_STAGE,this.onAdded);
      }

      private function onAdded(event:Event) : void
      {
         removeEventListener(Event.ADDED_TO_STAGE,this.onAdded);
         this.startup();
      }

      private function startup() : void
      {
         this.readParameters();
         this.loggedIn = this.saveMode == "authenticated" && this.endpoint.length > 0 && this.sessionToken.length > 0;
         try
         {
            if(ExternalInterface.available)
            {
               ExternalInterface.addCallback("eightbitgoSetSession",this.setSessionFromHost);
               ExternalInterface.addCallback("eightbitgoLoginSettled",this.settleLoginFromHost);
            }
         }
         catch(error:Error) {}
         // Loader 的 COMPLETE 与游戏侧监听器在同一轮事件里安装；延后一拍，避免连接事件抢跑。
         setTimeout(this.announceConnection,0);
      }

      private function announceConnection() : void
      {
         dispatchEvent(new Event("connected",true));
         dispatchEvent(new Event(this.loggedIn ? "logged in" : "logged out",true));
      }

      /** 登录后原地换会话，避免重新载入游戏丢掉尚未保存的波次。 */
      public function setSessionFromHost(token:String, name:String = "", avatar:String = "", mode:String = "authenticated") : Boolean
      {
         if(this.endpoint.length == 0) return false;
         var nextToken:String = this.stringValue(token);
         var wasLoggedIn:Boolean = this.loggedIn;
         var changed:Boolean = nextToken != this.sessionToken;
         if(changed)
         {
            this.sessionGeneration++;
            this.readGeneration++;
            this.pendingRead = false;
            this.cloudReady = false;
            this.revision = 0;
            this.writes = [];
         }
         this.sessionToken = nextToken;
         this.username = nextToken.length > 0 ? name : "";
         this.saveMode = nextToken.length > 0 ? "authenticated" : mode;
         this.loggedIn = nextToken.length > 0 && this.saveMode == "authenticated";
         this.loginPromptSent = false;
         if(wasLoggedIn != this.loggedIn || changed)
         {
            dispatchEvent(new Event(this.loggedIn ? "logged in" : "logged out",true));
            if(this.loggedIn && this.dataHandler != null) this.setDataHandler(this.dataHandler);
         }
         return true;
      }

      public function settleLoginFromHost() : Boolean
      {
         this.loginPromptSent = false;
         return true;
      }

      private function readParameters() : void
      {
         var params:Object = {};
         try
         {
            // Banana 是子 Loader；8BitGo 会话参数在最外层主 SWF 的 LoaderInfo 上。
            if(stage && stage.root && stage.root.loaderInfo) params = stage.root.loaderInfo.parameters;
            else if(loaderInfo) params = loaderInfo.parameters;
         }
         catch(error:Error)
         {
            params = {};
         }
         try
         {
            // 游戏可能在登录后才加载 Banana；读取播放器当前会话，避免沿用开局时的游客态。
            var current:Object = ExternalInterface.available ? ExternalInterface.call("__eightbitgoFlashSession") : null;
            if(current != null)
            {
               params.eightbitgo_save_token = current.eightbitgo_save_token;
               params.eightbitgo_username = current.eightbitgo_username;
               params.eightbitgo_save_mode = current.eightbitgo_save_mode;
            }
         }
         catch(error:Error) {}
         this.endpoint = this.stringValue(params.eightbitgo_save_endpoint);
         this.sessionToken = this.stringValue(params.eightbitgo_save_token);
         this.username = this.stringValue(params.eightbitgo_username);
         this.saveMode = this.stringValue(params.eightbitgo_save_mode);
         this.loginCallback = this.stringValue(params.eightbitgo_login_callback);
      }

      public function getVersion() : String
      {
         return "8bitgo-sas3-banana-1";
      }

      public function getUserName() : String
      {
         return this.loggedIn ? this.username : "";
      }

      public function getUserID() : String
      {
         // SAS3 只把它当非空身份标记；不把数据库主键或完整 JWT 暴露给旧 SWF。
         return this.loggedIn ? this.username : "";
      }

      public function enforcedLogin() : void
      {
         this.notifyLoginRequired();
      }

      /**
       * 登录态进入时 SAS3 安装这个回调。空云档会传 {}，游戏随后自动把游客本地档迁到云端；
       * 网络错误也传 {} 让游戏可继续，但 cloudReady 保持 false，本局不会反向覆盖服务器。
       */
      public function setDataHandler(callback:Function) : void
      {
         this.dataHandler = callback;
         if(callback == null || !this.loggedIn) return;
         this.readGeneration++;
         this.pendingRead = true;
         this.pump();
      }

      private function readSlot() : void
      {
         var generation:int = this.readGeneration;
         var session:int = this.sessionGeneration;
         this.pendingRead = false;
         this.cloudReady = false;
         this.post("/read",{"sessionToken":this.sessionToken,"key":SAVE_KEY},function(result:Object):void
         {
            if(session != sessionGeneration)
            {
               busy = false;
               pump();
               return;
            }
            var slotRevision:Number = result != null && result.revisions != null && result.revisions[SAVE_KEY] != null
               ? Number(result.revisions[SAVE_KEY]) : 0;
            if(generation == readGeneration && result != null && result.success === true && result.keys != null && result.revisions != null &&
               isFinite(slotRevision) && slotRevision >= 0 && Math.floor(slotRevision) == slotRevision)
            {
               mergeRevision(result);
               cloudReady = true;
               var value:Object = result.keys != null && result.keys[SAVE_KEY] != null ? result.keys[SAVE_KEY] : {};
               callOnce(dataHandler,value);
            }
            else if(generation == readGeneration)
            {
               cloudReady = false;
               callOnce(dataHandler,{});
            }
            busy = false;
            pump();
         });
      }

      /** 游戏每次保存给的是完整对象，所以直接覆盖 slot1，不存在半份档拼错的问题。 */
      public function save(data:Object, force:Boolean = false) : void
      {
         if(!this.loggedIn || !this.cloudReady || this.pendingRead || data == null || this.writes.length >= MAX_WRITES)
         {
            dispatchEvent(new Event("save error",true));
            return;
         }
         try
         {
            // 游戏可能继续修改传入对象；入队时固定本次完整快照。
            this.writes.push({"value":JSON.parse(JSON.stringify(data)),"opId":this.nextOpId()});
         }
         catch(error:Error)
         {
            dispatchEvent(new Event("save error",true));
            return;
         }
         this.pump();
      }

      private function pump() : void
      {
         if(this.busy) return;
         if(this.writes.length > 0)
         {
            var task:Object = this.writes.shift();
            if(!this.cloudReady)
            {
               dispatchEvent(new Event("save error",true));
               this.pump();
               return;
            }
            this.busy = true;
            this.writeSlot(task,0);
         }
         else if(this.pendingRead)
         {
            this.busy = true;
            this.readSlot();
         }
      }

      private function writeSlot(task:Object, attempt:int) : void
      {
         var generation:int = this.sessionGeneration;
         var body:Object = {
            "sessionToken":this.sessionToken,
            "key":SAVE_KEY,
            "value":task.value,
            "opId":task.opId,
            "expectedRevision":this.revision
         };
         this.post("/write-slot",body,function(result:Object):void
         {
            if(generation != sessionGeneration)
            {
               busy = false;
               pump();
               return;
            }
            if(result != null && result.success === true && result.data != null && result.data.revision != null &&
               !isNaN(Number(result.data.revision)))
            {
               revision = Number(result.data.revision);
               dispatchEvent(new Event("save ok",true));
            }
            else
            {
               var code:String = result != null && result.error != null ? String(result.error.code) : "network_error";
               if(attempt < 1 && (code == "network_error" || code == "timeout" || code == "invalid_response"))
               {
                  // 重试沿用同一个操作 ID 和版本，响应丢失时服务端可识别已完成的写入。
                  writeSlot(task,attempt + 1);
                  return;
               }
               // 结果未知或版本冲突时必须重新读档，不能继续用不确定的基线写入。
               cloudReady = false;
               dispatchEvent(new Event("save error",true));
            }
            busy = false;
            pump();
         });
      }

      /* ---------- SAS3 会探测、但不影响账号进度的旧 Banana 方法 ---------- */

      public function callServer(command:String, callback:Function, ... rest) : void
      {
         // additional-data 是旧活动 / 购买扩展，不是角色主进度。明确回空比让游戏无限等回调安全。
         this.callOnce(callback,null);
      }

      public function getServerTime() : void {}
      public function loginAsKongUser(name:String, id:String, token:String) : void { this.notifyLoginRequired(); }
      public function track(... rest) : void {}
      public function forceTrack(... rest) : void {}
      public function showLeaderboard(... rest) : void {}
      public function showAchievements(... rest) : void {}
      public function setAchievement(... rest) : void {}
      public function addAwesome(... rest) : void {}
      public function checkReward(... rest) : void {}
      public function claimReward(... rest) : void {}
      public function redeemCode(... rest) : void {}
      public function getConsecutiveLoginDaysCount(... rest) : void {}
      public function getCurrencyBalance(... rest) : void {}
      public function buyCurrencyItems(... rest) : void {}
      public function getCurrency(... rest) : void {}
      public function getPremiumCurrencyInventoryForGame(... rest) : void {}
      public function showItem(... rest) : void {}
      public function showItems(... rest) : void {}
      public function showStoreShop(... rest) : void {}
      public function showSpecials(... rest) : void {}

      public function setScore(score:Number, callback:Function = null, privateScore:Boolean = false, board:int = 0) : void
      {
         this.callOnce(callback,{"success":false,"error":"unsupported"});
      }

      public function getItemInfo(items:Array = null) : Array
      {
         return [];
      }

      private function notifyLoginRequired() : void
      {
         if(this.loginPromptSent || this.saveMode != "guest" || this.loginCallback.length == 0) return;
         if(!/^[A-Za-z_$][A-Za-z0-9_$.]{0,127}$/.test(this.loginCallback)) return;
         try
         {
            if(ExternalInterface.available)
            {
               ExternalInterface.call(this.loginCallback,"login_required");
               this.loginPromptSent = true;
            }
         }
         catch(error:Error)
         {
            // 登录框不可用不能影响游客本地进度或联机。
         }
      }

      private function post(path:String, body:Object, callback:Function) : void
      {
         var loader:URLLoader = new URLLoader();
         loader.dataFormat = URLLoaderDataFormat.TEXT;
         var timer:Timer = new Timer(12000,1);
         var done:Boolean = false;
         var parseResponse:Function = function():Object
         {
            try { return JSON.parse(String(loader.data)); }
            catch(error:Error) { return null; }
         };
         var finish:Function = function(result:Object):void
         {
            if(done) return;
            done = true;
            timer.stop();
            loader.removeEventListener(Event.COMPLETE,onComplete);
            loader.removeEventListener(IOErrorEvent.IO_ERROR,onFailure);
            loader.removeEventListener(SecurityErrorEvent.SECURITY_ERROR,onFailure);
            callOnce(callback,result);
         };
         var onComplete:Function = function(event:Event):void
         {
            finish(parseResponse() || {"success":false,"error":{"code":"invalid_response"}});
         };
         var onFailure:Function = function(event:Event):void
         {
            // 错误响应可能带着版本冲突信息，不能一律当成网络错误重试。
            finish(parseResponse() || {"success":false,"error":{"code":"network_error"}});
         };
         timer.addEventListener(TimerEvent.TIMER_COMPLETE,function(event:TimerEvent):void
         {
            try { loader.close(); } catch(error:Error) {}
            finish({"success":false,"error":{"code":"timeout"}});
         });
         loader.addEventListener(Event.COMPLETE,onComplete);
         loader.addEventListener(IOErrorEvent.IO_ERROR,onFailure);
         loader.addEventListener(SecurityErrorEvent.SECURITY_ERROR,onFailure);
         try
         {
            var request:URLRequest = new URLRequest(this.endpoint + path);
            request.method = URLRequestMethod.POST;
            request.contentType = "application/json";
            request.data = JSON.stringify(body);
            timer.start();
            loader.load(request);
         }
         catch(error:Error)
         {
            finish({"success":false,"error":{"code":"network_error"}});
         }
      }

      private function mergeRevision(result:Object) : void
      {
         try
         {
            this.revision = result.revisions[SAVE_KEY] == null ? 0 : Number(result.revisions[SAVE_KEY]);
         }
         catch(error:Error)
         {
            // 旧服务端没有 revisions 时按 0 开始；读档本身仍然有效。
         }
      }

      private function nextOpId() : String
      {
         this.opCounter++;
         return "sas3-" + new Date().time.toString(36) + "-" + this.opCounter.toString(36) + "-" + int(Math.random() * 0x7fffffff).toString(36);
      }

      private function callOnce(callback:Function, value:Object) : void
      {
         if(callback == null) return;
         try { callback(value); } catch(error:Error) {}
      }

      private function stringValue(value:*) : String
      {
         return value == null ? "" : String(value);
      }
   }
}
