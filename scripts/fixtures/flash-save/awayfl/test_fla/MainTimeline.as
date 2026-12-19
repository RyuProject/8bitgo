package test_fla {
  import flash.display.MovieClip;
  import flash.net.SharedObject;
  import flash.events.KeyboardEvent;
  import flash.ui.Keyboard;
  public dynamic class MainTimeline extends MovieClip {
    private var slot:SharedObject;
    private var shared:SharedObject;
    public function MainTimeline() {
      slot = SharedObject.getLocal('slot1');
      shared = SharedObject.getLocal('rootSlot', '/');
      if (slot.data.progress == null) slot.data.progress = 7;
      if (shared.data.progress == null) shared.data.progress = 11;
      slot.flush();
      shared.flush();
      addEventListener(KeyboardEvent.KEY_DOWN, onKey);
    }
    private function onKey(e:KeyboardEvent):void {
      if (e.keyCode == Keyboard.SPACE) {
        slot.data.progress++;
        shared.data.progress++;
        // 不手动 flush，导出应主动收集游戏内刚改的进度。
      }
    }
  }
}
