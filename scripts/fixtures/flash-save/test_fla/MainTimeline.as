package test_fla {
  import flash.display.MovieClip;
  import flash.net.SharedObject;
  import flash.external.ExternalInterface;
  public dynamic class MainTimeline extends MovieClip {
    private var slot:SharedObject;
    private var shared:SharedObject;
    public function MainTimeline() {
      slot = SharedObject.getLocal('slot1');
      shared = SharedObject.getLocal('rootSlot', '/');
      if (ExternalInterface.available) {
        ExternalInterface.addCallback('writeProgress', writeProgress);
        ExternalInterface.addCallback('writeDeferred', writeDeferred);
        ExternalInterface.addCallback('readProgress', readProgress);
        ExternalInterface.addCallback('removeProgress', removeProgress);
        ExternalInterface.addCallback('writeRoot', writeRoot);
        ExternalInterface.addCallback('readRoot', readRoot);
      }
    }
    public function writeProgress(value:int):int { slot.data.progress = value; slot.flush(); return value; }
    public function writeDeferred(value:int):int { slot.data.progress = value; return value; }
    public function readProgress():int { return slot.data.progress == null ? 0 : int(slot.data.progress); }
    public function removeProgress():void { slot.clear(); }
    public function writeRoot(value:int):int { shared.data.progress = value; shared.flush(); return value; }
    public function readRoot():int { return shared.data.progress == null ? 0 : int(shared.data.progress); }
  }
}
