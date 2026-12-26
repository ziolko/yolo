// gpu/share.h for macOS: an IOSurface, which Dawn draws into as a texture and the window gets
// through a Mach port (runtime.cpp, "Scenes").
#include "share.h"

bool sceneFind(const std::string &name);
void *sceneSurface(int width, int height);
void sceneSurfaceDrop(void *surface);
bool sceneSurfaceInUse(void *surface);
bool sceneSend(void *surface, int view);

using namespace wgpu;

namespace share {

bool needs(const Adapter &adapter, std::vector<FeatureName> &features) {
  if (!adapter.HasFeature(FeatureName::SharedTextureMemoryIOSurface) || !adapter.HasFeature(FeatureName::SharedFenceMTLSharedEvent)) return false;
  features.push_back(FeatureName::SharedTextureMemoryIOSurface);
  features.push_back(FeatureName::SharedFenceMTLSharedEvent);
  return true;
}

bool open(const std::string &window) { return sceneFind(window); }

bool make(const Device &device, uint32_t width, uint32_t height, TextureFormat kept, TextureFormat seen, Surface &out) {
  out.handle = sceneSurface((int)width, (int)height);
  if (!out.handle) return false;
  SharedTextureMemoryIOSurfaceDescriptor from{};
  from.ioSurface = out.handle;
  SharedTextureMemoryDescriptor md{};
  md.nextInChain = &from;
  out.memory = device.ImportSharedTextureMemory(&md);
  TextureDescriptor d{};
  d.size = {width, height, 1};
  d.format = kept;
  d.usage = TextureUsage::RenderAttachment;
  d.viewFormatCount = 1;
  d.viewFormats = &seen;
  out.texture = out.memory.CreateTexture(&d);
  return true;
}

void drop(Surface &surface) {
  if (surface.handle) sceneSurfaceDrop(surface.handle);
  surface = Surface();
}

bool busy(const Surface &surface) { return sceneSurfaceInUse(surface.handle); }

bool send(const Surface &surface, int view) { return sceneSend(surface.handle, view); }

}
