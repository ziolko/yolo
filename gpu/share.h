// What showing a view's frames in the window takes from the system (M607): memory that the
// graphics card draws into here and the window's process shows, without a copy. gpu/device.cpp
// knows only this; share_mac.cpp is the one for macOS (an IOSurface, sent on a Mach port). One
// for Direct3D takes a DXGI shared handle, one for Vulkan a dma-buf.
#pragma once
#include <webgpu/webgpu_cpp.h>

#include <string>
#include <vector>

namespace share {

// What the device must be able to do for it, added to `features`; false: this card cannot.
bool needs(const wgpu::Adapter &adapter, std::vector<wgpu::FeatureName> &features);

// Finds the window that waits under this name. Called before the helper is closed in.
bool open(const std::string &window);

struct Surface {
  void *handle = nullptr;       // the system's
  wgpu::SharedTextureMemory memory;
  wgpu::Texture texture;        // drawn to between memory.BeginAccess and EndAccess
};

// Memory for frames of this size: a texture of the format `kept`, also seen as `seen`.
bool make(const wgpu::Device &device, uint32_t width, uint32_t height, wgpu::TextureFormat kept, wgpu::TextureFormat seen, Surface &out);
void drop(Surface &surface);

// Whether the window shows it, or may yet.
bool busy(const Surface &surface);

// Hands a drawn frame to the window. False: the window has not taken the one before yet, and
// this one is left out.
bool send(const Surface &surface, int view);

}
