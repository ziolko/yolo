// The 3D helper's drawing (std/scene/device says what is asked; M607), over Dawn: Metal,
// Direct3D or Vulkan by the system. What is here knows no scenes and no tools, only numbered
// buffers and textures, and frames made of draws of them; scene/server.yolo, the one that
// asks, has checked all of it.
//
// The frames of a view go to the window in memory both share (share.h, the one part that
// differs by system), or, without a window, into a texture that can be read back.
#include "share.h"

#include <atomic>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <cstdio>
#include <cstring>
#include <map>
#include <mutex>
#include <string>
#include <thread>
#include <unistd.h>
#include <vector>

using namespace wgpu;

static const TextureFormat seen = TextureFormat::BGRA8UnormSrgb;     // as drawn to: the light, linear
static const TextureFormat kept = TextureFormat::BGRA8Unorm;         // as the window takes it
static const TextureFormat depths = TextureFormat::Depth32Float;
static const uint32_t frameBytes = 528, lookBytes = 64, lookStep = 256;
static const uint32_t shadowSide = 2048;                              // the shadows' picture, as scene/server.yolo counts on
static const int patience = 2000;                                     // ms one thing asked may take

struct View {
  uint32_t width = 0, height = 0;
  TextureView colour, depth;    // with four samples a pixel
  std::vector<share::Surface> shared;   // those the window gets in turn
  void *last = nullptr;         // the one sent last
  Texture alone;                // the frame, when there is no window
};

struct Buffers {
  Buffer vertices, indices;
};

static Instance instance;
static Adapter adapter;
static Device device;
static Queue queue;
static Texture target(uint32_t width, uint32_t height, TextureFormat format, uint32_t samples, TextureUsage usage);
static BindGroupLayout frameLayout, lookLayout, fillLayout, shadeLayout;
static RenderPipeline shadePipeline;            // what the sun sees: depth alone
static TextureView shades;
static BindGroup shadeGroup;                    // the frame for it: without the shadows' picture, which it draws
static RenderPipeline fillPipeline;
static RenderPipeline pipelines[4];             // + 1: both sides, + 2: seen through
static Sampler samplers[4];                     // + 1: smooth, + 2: repeated
static Buffer frameBuffer, lookBuffer, placeBuffer;
static BindGroup frameGroup;
static QuerySet times;
static Buffer timesMade, timesRead;
static std::map<int64_t, Buffers> buffers;
static std::map<int64_t, BindGroup> textures;   // 0: white
static std::map<int64_t, View> views;
static bool windowed = false, timed = false;
// Whether what a frame is drawn to with samples and its depth, which are never read after
// the frame, can live in the card's tiles alone and take no memory (M629: 31 bytes a pixel).
static bool passing = false;
static std::mutex wrongLock;
static std::string wrong;                       // the first thing the card complained of

static double now() { return std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now().time_since_epoch()).count(); }

static void complain(const char *what, StringView why) {
  std::lock_guard<std::mutex> lock(wrongLock);
  if (wrong.empty()) wrong = std::string(what) + std::string(std::string_view(why));
}

// Ends the helper when the card does not finish what it was asked: a scene that hangs takes
// only itself down.
static std::atomic<double> deadline{0};
struct Watched {
  Watched() { deadline = now() + patience; }
  ~Watched() { deadline = 0; }
};
static void watch() {
  while (true) {
    std::this_thread::sleep_for(std::chrono::milliseconds(100));
    double until = deadline;
    if (until > 0 && now() > until) {
      fprintf(stderr, "the graphics card did not finish in %d ms\n", patience);
      _exit(3);
    }
  }
}

static bool wait(Future future) { return instance.WaitAny(future, UINT64_MAX) == WaitStatus::Success; }
static bool finished() {
  bool ok = false;
  wait(queue.OnSubmittedWorkDone(CallbackMode::WaitAnyOnly, [&ok](QueueWorkDoneStatus status, StringView) { ok = status == QueueWorkDoneStatus::Success; }));
  return ok;
}

static Buffer bufferOf(uint64_t size, BufferUsage usage) {
  BufferDescriptor d{};
  d.size = (size + 3) / 4 * 4;
  d.usage = usage;
  return device.CreateBuffer(&d);
}

static Buffer filled(const char *from, uint64_t size, BufferUsage usage) {
  Buffer made = bufferOf(size, usage | BufferUsage::CopyDst);
  if (made) queue.WriteBuffer(made, 0, from, size);
  return made;
}

static BindGroup textured(const Texture &texture, int how) {
  BindGroupEntry e[3] = {};
  e[0].binding = 0; e[0].buffer = lookBuffer; e[0].size = lookBytes;
  e[1].binding = 1; e[1].sampler = samplers[how];
  e[2].binding = 2; e[2].textureView = texture.CreateView();
  BindGroupDescriptor d{};
  d.layout = lookLayout;
  d.entryCount = 3;
  d.entries = e;
  return device.CreateBindGroup(&d);
}

// Half the size, each pixel the light of the four under it.
static std::vector<uint8_t> halved(const std::vector<uint8_t> &from, uint32_t w, uint32_t h) {
  static float light[256];
  static bool ready = false;
  if (!ready) {
    for (int i = 0; i < 256; i++) light[i] = i <= 10 ? i / 255.0f / 12.92f : std::pow((i / 255.0f + 0.055f) / 1.055f, 2.4f);
    ready = true;
  }
  auto shown = [](float v) { return (uint8_t)((v <= 0.0031308f ? v * 12.92f : 1.055f * std::pow(v, 1 / 2.4f) - 0.055f) * 255 + 0.5f); };
  uint32_t wide = std::max(1u, w / 2), high = std::max(1u, h / 2);
  std::vector<uint8_t> out((size_t)wide * high * 4);
  for (uint32_t y = 0; y < high; y++) {
    for (uint32_t x = 0; x < wide; x++) {
      const uint8_t *p[4];
      for (int k = 0; k < 4; k++) p[k] = &from[((size_t)std::min(h - 1, y * 2 + k / 2) * w + std::min(w - 1, x * 2 + k % 2)) * 4];
      // A pixel that is not there has no colour to give.
      float cover = 0, sum[3] = {};
      for (int k = 0; k < 4; k++) {
        cover += p[k][3];
        for (int c = 0; c < 3; c++) sum[c] += light[p[k][c]] * p[k][3];
      }
      uint8_t *to = &out[((size_t)y * wide + x) * 4];
      for (int c = 0; c < 3; c++) to[c] = cover > 0 ? shown(sum[c] / cover) : p[0][c];
      to[3] = (uint8_t)(cover / 4 + 0.5f);
    }
  }
  return out;
}

// The pixels are drawn into the texture, not copied: for copies the system's driver has
// programs of its own, which it translates when a size first asks for one. That is out of
// reach of a helper closed in, and ended it (seen from 2048 by 4096 pixels up).
static void fill(const TextureView &to, uint32_t width, const std::vector<uint8_t> &pixels) {
  Buffer from = bufferOf(pixels.size() + 4, BufferUsage::Storage | BufferUsage::CopyDst);
  queue.WriteBuffer(from, 0, &width, 4);
  queue.WriteBuffer(from, 4, pixels.data(), pixels.size());
  BindGroupEntry e{};
  e.buffer = from;
  e.size = from.GetSize();
  BindGroupDescriptor gd{};
  gd.layout = fillLayout;
  gd.entryCount = 1;
  gd.entries = &e;
  RenderPassColorAttachment colour{};
  colour.view = to;
  colour.loadOp = LoadOp::Clear;
  colour.storeOp = StoreOp::Store;
  RenderPassDescriptor pd{};
  pd.colorAttachmentCount = 1;
  pd.colorAttachments = &colour;
  CommandEncoder encoder = device.CreateCommandEncoder();
  RenderPassEncoder pass = encoder.BeginRenderPass(&pd);
  pass.SetPipeline(fillPipeline);
  pass.SetBindGroup(0, device.CreateBindGroup(&gd));
  pass.Draw(3);
  pass.End();
  CommandBuffer commands = encoder.Finish();
  queue.Submit(1, &commands);
}

static BindGroup textureOf(uint32_t width, uint32_t height, int how, const char *data) {
  TextureDescriptor d{};
  d.size = {width, height, 1};
  d.format = TextureFormat::RGBA8UnormSrgb;
  d.usage = TextureUsage::TextureBinding | TextureUsage::RenderAttachment;
  // As they are: the pixels are given as the texture keeps them.
  TextureFormat plain = TextureFormat::RGBA8Unorm;
  d.viewFormatCount = 1;
  d.viewFormats = &plain;
  for (uint32_t side = std::max(width, height); side > 1; side /= 2) d.mipLevelCount++;
  Texture made = device.CreateTexture(&d);
  std::vector<uint8_t> pixels((const uint8_t *)data, (const uint8_t *)data + (size_t)width * height * 4);
  for (uint32_t level = 0; level < d.mipLevelCount; level++) {
    TextureViewDescriptor one{};
    one.format = plain;
    one.baseMipLevel = level;
    one.mipLevelCount = 1;
    one.usage = TextureUsage::RenderAttachment;
    fill(made.CreateView(&one), width, pixels);
    if (level + 1 < d.mipLevelCount) {
      pixels = halved(pixels, width, height);
      width = std::max(1u, width / 2);
      height = std::max(1u, height / 2);
    }
  }
  return textured(made, how);
}

static void makePipelines(const std::string &shader) {
  ShaderSourceWGSL source{};
  source.code = StringView(shader.data(), shader.size());
  ShaderModuleDescriptor md{};
  md.nextInChain = &source;
  ShaderModule module = device.CreateShaderModule(&md);

  BindGroupLayoutEntry frame[3] = {};
  frame[0].visibility = ShaderStage::Vertex | ShaderStage::Fragment;
  frame[0].buffer.type = BufferBindingType::Uniform;
  frame[1].binding = 1;
  frame[1].visibility = ShaderStage::Fragment;
  frame[1].texture.sampleType = TextureSampleType::Depth;
  frame[2].binding = 2;
  frame[2].visibility = ShaderStage::Fragment;
  frame[2].sampler.type = SamplerBindingType::Comparison;
  BindGroupLayoutDescriptor fd{};
  fd.entryCount = 3;
  fd.entries = frame;
  frameLayout = device.CreateBindGroupLayout(&fd);
  fd.entryCount = 1;
  shadeLayout = device.CreateBindGroupLayout(&fd);
  BindGroupLayoutEntry look[3] = {};
  look[0].visibility = ShaderStage::Vertex | ShaderStage::Fragment;
  look[0].buffer.type = BufferBindingType::Uniform;
  look[0].buffer.hasDynamicOffset = true;
  look[1].binding = 1;
  look[1].visibility = ShaderStage::Fragment;
  look[1].sampler.type = SamplerBindingType::Filtering;
  look[2].binding = 2;
  look[2].visibility = ShaderStage::Fragment;
  look[2].texture.sampleType = TextureSampleType::Float;
  BindGroupLayoutDescriptor ld{};
  ld.entryCount = 3;
  ld.entries = look;
  lookLayout = device.CreateBindGroupLayout(&ld);
  BindGroupLayout both[] = {frameLayout, lookLayout};
  PipelineLayoutDescriptor pd{};
  pd.bindGroupLayoutCount = 2;
  pd.bindGroupLayouts = both;

  VertexAttribute corner[4] = {}, place[4] = {};
  auto attribute = [](VertexAttribute &a, VertexFormat format, uint64_t offset, uint32_t at) { a.format = format; a.offset = offset; a.shaderLocation = at; };
  attribute(corner[0], VertexFormat::Float32x3, 0, 0);
  attribute(corner[1], VertexFormat::Float32x3, 12, 1);
  attribute(corner[2], VertexFormat::Float32x2, 24, 2);
  attribute(corner[3], VertexFormat::Unorm8x4, 32, 3);
  attribute(place[0], VertexFormat::Float32x3, 0, 4);
  attribute(place[1], VertexFormat::Float32x4, 12, 5);
  attribute(place[2], VertexFormat::Float32x3, 28, 6);
  attribute(place[3], VertexFormat::Unorm8x4, 40, 7);
  VertexBufferLayout given[2] = {};
  given[0].arrayStride = 36; given[0].attributeCount = 4; given[0].attributes = corner; given[0].stepMode = VertexStepMode::Vertex;
  given[1].arrayStride = 44; given[1].attributeCount = 4; given[1].attributes = place; given[1].stepMode = VertexStepMode::Instance;

  for (int k = 0; k < 4; k++) {
    BlendState blend{};
    blend.color.srcFactor = BlendFactor::SrcAlpha;
    blend.color.dstFactor = BlendFactor::OneMinusSrcAlpha;
    blend.alpha.srcFactor = BlendFactor::Zero;
    blend.alpha.dstFactor = BlendFactor::One;
    ColorTargetState target{};
    target.format = seen;
    if (k & 2) target.blend = &blend;
    FragmentState fragment{};
    fragment.module = module;
    fragment.entryPoint = "colour";
    fragment.targetCount = 1;
    fragment.targets = &target;
    DepthStencilState depth{};
    depth.format = depths;
    depth.depthWriteEnabled = (k & 2) ? OptionalBool::False : OptionalBool::True;
    depth.depthCompare = CompareFunction::LessEqual;
    RenderPipelineDescriptor d{};
    d.layout = device.CreatePipelineLayout(&pd);
    d.vertex.module = module;
    d.vertex.entryPoint = "corner";
    d.vertex.bufferCount = 2;
    d.vertex.buffers = given;
    d.primitive.frontFace = FrontFace::CCW;
    d.primitive.cullMode = (k & 1) ? CullMode::None : CullMode::Back;
    d.depthStencil = &depth;
    d.multisample.count = 4;
    d.fragment = &fragment;
    pipelines[k] = device.CreateRenderPipeline(&d);
  }
  {
    BindGroupLayout both[] = {shadeLayout, lookLayout};
    PipelineLayoutDescriptor sd{};
    sd.bindGroupLayoutCount = 2;
    sd.bindGroupLayouts = both;
    FragmentState fragment{};
    fragment.module = module;
    fragment.entryPoint = "shadeCut";
    DepthStencilState depth{};
    depth.format = depths;
    depth.depthWriteEnabled = OptionalBool::True;
    depth.depthCompare = CompareFunction::LessEqual;
    // Away from the sun a little, more on sides that lean: a side does not shade itself.
    depth.depthBias = 2;
    depth.depthBiasSlopeScale = 2.0f;
    RenderPipelineDescriptor d{};
    d.layout = device.CreatePipelineLayout(&sd);
    d.vertex.module = module;
    d.vertex.entryPoint = "shadeCorner";
    d.vertex.bufferCount = 2;
    d.vertex.buffers = given;
    d.primitive.cullMode = CullMode::None;
    d.depthStencil = &depth;
    d.fragment = &fragment;
    shadePipeline = device.CreateRenderPipeline(&d);
  }
  BindGroupLayoutEntry given1{};
  given1.visibility = ShaderStage::Fragment;
  given1.buffer.type = BufferBindingType::ReadOnlyStorage;
  BindGroupLayoutDescriptor gd{};
  gd.entryCount = 1;
  gd.entries = &given1;
  fillLayout = device.CreateBindGroupLayout(&gd);
  PipelineLayoutDescriptor fp{};
  fp.bindGroupLayoutCount = 1;
  fp.bindGroupLayouts = &fillLayout;
  ColorTargetState target{};
  target.format = TextureFormat::RGBA8Unorm;
  FragmentState fragment{};
  fragment.module = module;
  fragment.entryPoint = "pixel";
  fragment.targetCount = 1;
  fragment.targets = &target;
  RenderPipelineDescriptor rd{};
  rd.layout = device.CreatePipelineLayout(&fp);
  rd.vertex.module = module;
  rd.vertex.entryPoint = "whole";
  rd.fragment = &fragment;
  fillPipeline = device.CreateRenderPipeline(&rd);

  for (int k = 0; k < 4; k++) {
    SamplerDescriptor d{};
    d.magFilter = (k & 1) ? FilterMode::Linear : FilterMode::Nearest;
    d.minFilter = FilterMode::Linear;
    d.mipmapFilter = MipmapFilterMode::Linear;
    // Ground seen at a low angle stays sharp along the way one looks.
    if (k & 1) d.maxAnisotropy = 8;
    d.addressModeU = d.addressModeV = (k & 2) ? AddressMode::Repeat : AddressMode::ClampToEdge;
    samplers[k] = device.CreateSampler(&d);
  }
}

static bool rehearse(std::string &error);

// Finds a card, the window with this name ("": none) and gets all ready that the system has
// to give, so that the helper can be closed in after it.
static bool begin(const std::string &name, const std::string &shader, bool &software, std::string &error) {
  std::thread(watch).detach();
  InstanceFeatureName waits = InstanceFeatureName::TimedWaitAny;
  InstanceDescriptor id{};
  id.requiredFeatureCount = 1;
  id.requiredFeatures = &waits;
  instance = CreateInstance(&id);
  RequestAdapterOptions options{};
  options.powerPreference = PowerPreference::HighPerformance;
  wait(instance.RequestAdapter(&options, CallbackMode::WaitAnyOnly, [](RequestAdapterStatus, Adapter found, StringView) { adapter = found; }));
  if (!adapter) { error = "this computer has no graphics card that can draw 3D"; return false; }
  AdapterInfo info;
  adapter.GetInfo(&info);
  software = info.adapterType == AdapterType::CPU;
  windowed = !name.empty();
  timed = adapter.HasFeature(FeatureName::TimestampQuery);
  std::vector<FeatureName> features;
  if (windowed && !share::needs(adapter, features)) { error = "the graphics card cannot share its pictures with the window"; return false; }
  if (timed) features.push_back(FeatureName::TimestampQuery);
  passing = adapter.HasFeature(FeatureName::TransientAttachments);
  if (passing) features.push_back(FeatureName::TransientAttachments);
  DeviceDescriptor dd{};
  dd.requiredFeatureCount = features.size();
  dd.requiredFeatures = features.data();
  dd.SetUncapturedErrorCallback([](const Device &, ErrorType, StringView why) { complain("", why); });
  dd.SetDeviceLostCallback(CallbackMode::AllowSpontaneous, [](const Device &, DeviceLostReason reason, StringView why) {
    // Nothing made on it is of use any more: the helper ends, and the tool asks for a new stage.
    if (reason == DeviceLostReason::Destroyed) return;
    fprintf(stderr, "the graphics card was lost: %.*s\n", (int)why.length, why.data);
    _exit(4);
  });
  wait(adapter.RequestDevice(&dd, CallbackMode::WaitAnyOnly, [](RequestDeviceStatus, Device made, StringView) { device = made; }));
  if (!device) { error = "the graphics card could not be opened"; return false; }
  queue = device.GetQueue();
  if (windowed && !share::open(name)) { error = "the window for the scene is not there"; return false; }
  makePipelines(shader);
  frameBuffer = bufferOf(frameBytes, BufferUsage::Uniform | BufferUsage::CopyDst);
  shades = target(shadowSide, shadowSide, depths, 1, TextureUsage::RenderAttachment | TextureUsage::TextureBinding).CreateView();
  SamplerDescriptor sd{};
  sd.magFilter = sd.minFilter = FilterMode::Linear;
  sd.compare = CompareFunction::LessEqual;
  BindGroupEntry e[3] = {};
  e[0].buffer = frameBuffer;
  e[0].size = frameBytes;
  e[1].binding = 1;
  e[1].textureView = shades;
  e[2].binding = 2;
  e[2].sampler = device.CreateSampler(&sd);
  BindGroupDescriptor gd{};
  gd.layout = frameLayout;
  gd.entryCount = 3;
  gd.entries = e;
  frameGroup = device.CreateBindGroup(&gd);
  gd.layout = shadeLayout;
  gd.entryCount = 1;
  shadeGroup = device.CreateBindGroup(&gd);
  // Room for the looks of as many draws as a frame may have (std/scene/limits).
  lookBuffer = bufferOf(1024 * lookStep, BufferUsage::Uniform | BufferUsage::CopyDst);
  textures[0] = textureOf(1, 1, 0, "\xff\xff\xff\xff");
  if (timed) {
    QuerySetDescriptor qd{};
    qd.type = QueryType::Timestamp;
    qd.count = 2;
    times = device.CreateQuerySet(&qd);
    timesMade = bufferOf(16, BufferUsage::QueryResolve | BufferUsage::CopySrc);
    timesRead = bufferOf(16, BufferUsage::MapRead | BufferUsage::CopyDst);
  }
  return finished() && rehearse(error);
}

static Texture target(uint32_t width, uint32_t height, TextureFormat format, uint32_t samples, TextureUsage usage) {
  TextureDescriptor d{};
  d.size = {width, height, 1};
  d.format = format;
  d.sampleCount = samples;
  d.usage = usage;
  TextureFormat also = seen;
  if (format == kept) { d.viewFormatCount = 1; d.viewFormats = &also; }
  return device.CreateTexture(&d);
}

static void emptied(View &view) {
  for (share::Surface &one : view.shared) share::drop(one);
  view = View();
}

static void sized(View &view, uint32_t width, uint32_t height) {
  if (view.width == width && view.height == height) return;
  emptied(view);
  view.width = width;
  view.height = height;
  TextureUsage drawnTo = TextureUsage::RenderAttachment | (passing ? TextureUsage::TransientAttachment : TextureUsage::None);
  view.colour = target(width, height, seen, 4, drawnTo).CreateView();
  view.depth = target(width, height, depths, 4, drawnTo).CreateView();
  if (!windowed) view.alone = target(width, height, kept, 1, TextureUsage::RenderAttachment | TextureUsage::CopySrc);
}

// One of the view's surfaces that is not on the screen, nor on its way there; none when the
// window keeps them all for a while.
static share::Surface *freeSurface(View &view, std::string &error) {
  for (int tries = 0; tries < 100; tries++) {
    for (share::Surface &one : view.shared) if (one.handle != view.last && !share::busy(one)) return &one;
    if (view.shared.size() < 3) {
      share::Surface made;
      if (!share::make(device, view.width, view.height, kept, seen, made)) { error = "no memory to share a picture of the scene with the window"; return nullptr; }
      view.shared.push_back(made);
      return &view.shared.back();
    }
    std::this_thread::sleep_for(std::chrono::milliseconds(1));
  }
  return nullptr;
}

// One draw, as the server says it: how it looks, and what of what.
struct Draw {
  float look[16];
  uint32_t pipeline, mesh, texture, crowd, first, count, indices, spare;
};

static bool frame(int64_t which, uint32_t width, uint32_t height, const std::string &data, std::string &bytes, std::string &error) {
  uint32_t count = 0;
  memcpy(&count, data.data() + frameBytes, 4);
  std::vector<Draw> draws(count);
  size_t at = frameBytes + 4;
  memcpy(draws.data(), data.data() + at, count * sizeof(Draw));
  at += count * sizeof(Draw);
  queue.WriteBuffer(frameBuffer, 0, data.data(), frameBytes);
  std::vector<char> looks((size_t)std::max(1u, count) * lookStep);
  for (uint32_t k = 0; k < count; k++) memcpy(&looks[(size_t)k * lookStep], draws[k].look, lookBytes);
  queue.WriteBuffer(lookBuffer, 0, looks.data(), looks.size());
  if (data.size() > at) {
    if (!placeBuffer || placeBuffer.GetSize() < data.size() - at) placeBuffer = bufferOf((data.size() - at) * 3 / 2, BufferUsage::Vertex | BufferUsage::CopyDst);
    queue.WriteBuffer(placeBuffer, 0, data.data() + at, data.size() - at);
  }

  View &view = views[which];
  sized(view, width, height);
  share::Surface *shared = windowed ? freeSurface(view, error) : nullptr;
  bytes.assign(4, '\0');
  if (!error.empty()) return false;
  // The window is busy: this frame is left out, and the tool goes on.
  if (windowed && !shared) return true;
  if (shared) {
    SharedTextureMemoryBeginAccessDescriptor b{};
    b.initialized = false;
    b.concurrentRead = false;
    if (shared->memory.BeginAccess(shared->texture, &b) != Status::Success) { error = "the shared picture cannot be drawn on"; return false; }
  }
  TextureViewDescriptor as{};
  as.format = seen;
  RenderPassColorAttachment colour{};
  colour.view = view.colour;
  colour.resolveTarget = (shared ? shared->texture : view.alone).CreateView(&as);
  colour.loadOp = LoadOp::Clear;
  colour.storeOp = StoreOp::Discard;
  float back[4];
  memcpy(back, data.data() + 96, sizeof back);
  colour.clearValue = {back[0], back[1], back[2], 1.0};
  RenderPassDepthStencilAttachment depth{};
  depth.view = view.depth;
  depth.depthLoadOp = LoadOp::Clear;
  depth.depthStoreOp = StoreOp::Discard;
  depth.depthClearValue = 1.0f;
  RenderPassDescriptor pd{};
  pd.colorAttachmentCount = 1;
  pd.colorAttachments = &colour;
  pd.depthStencilAttachment = &depth;
  PassTimestampWrites stamps{};
  stamps.querySet = times;
  stamps.beginningOfPassWriteIndex = 0;
  stamps.endOfPassWriteIndex = 1;
  if (timed) pd.timestampWrites = &stamps;
  CommandEncoder encoder = device.CreateCommandEncoder();
  // All the draws, or for the shadows' picture those of things that have a shadow.
  auto drawn = [&](RenderPassEncoder &pass, bool shade) {
    for (uint32_t k = 0; k < count; k++) {
      const Draw &d = draws[k];
      auto mesh = buffers.find(d.mesh), crowd = buffers.find(d.crowd);
      auto texture = textures.find(d.texture);
      if (mesh == buffers.end() || texture == textures.end() || (d.crowd && crowd == buffers.end()) || d.count == 0) continue;
      if (shade && !(d.pipeline & 4)) continue;
      uint32_t offset = k * lookStep;
      pass.SetPipeline(shade ? shadePipeline : pipelines[d.pipeline & 3]);
      pass.SetBindGroup(1, texture->second, 1, &offset);
      pass.SetVertexBuffer(0, mesh->second.vertices);
      pass.SetVertexBuffer(1, d.crowd ? crowd->second.vertices : placeBuffer);
      pass.SetIndexBuffer(mesh->second.indices, IndexFormat::Uint32);
      pass.DrawIndexed(d.indices, d.count, 0, 0, d.first);
    }
  };
  float shadows = 0;
  memcpy(&shadows, data.data() + 480, 4);
  if (shadows > 0.5f) {
    RenderPassDepthStencilAttachment far{};
    far.view = shades;
    far.depthLoadOp = LoadOp::Clear;
    far.depthStoreOp = StoreOp::Store;
    far.depthClearValue = 1.0f;
    RenderPassDescriptor sd{};
    sd.depthStencilAttachment = &far;
    RenderPassEncoder pass = encoder.BeginRenderPass(&sd);
    pass.SetBindGroup(0, shadeGroup);
    drawn(pass, true);
    pass.End();
  }
  RenderPassEncoder pass = encoder.BeginRenderPass(&pd);
  pass.SetBindGroup(0, frameGroup);
  drawn(pass, false);
  pass.End();
  if (timed) {
    encoder.ResolveQuerySet(times, 0, 2, timesMade, 0);
    encoder.CopyBufferToBuffer(timesMade, 0, timesRead, 0, 16);
  }
  CommandBuffer commands = encoder.Finish();
  queue.Submit(1, &commands);
  if (shared) {
    SharedTextureMemoryEndAccessState end{};
    shared->memory.EndAccess(shared->texture, &end);
  }
  if (!finished()) { error = "the graphics card did not draw the scene"; return false; }
  uint64_t took[2] = {};
  if (timed && wait(timesRead.MapAsync(MapMode::Read, 0, 16, CallbackMode::WaitAnyOnly, [](MapAsyncStatus, StringView) {}))) {
    if (const void *read = timesRead.GetConstMappedRange(0, 16)) memcpy(took, read, sizeof took);
    timesRead.Unmap();
  }
  // How long the card worked on it, in millionths of a second; 0 when it does not say.
  uint32_t micros = took[1] > took[0] ? (uint32_t)((took[1] - took[0]) / 1000) : 0;
  bytes.assign((const char *)&micros, 4);
  if (shared && share::send(*shared, (int)which)) view.last = shared->handle;
  return true;
}

static bool picture(int64_t which, std::string &bytes, std::string &error);

// Does each thing once, on a view of its own that no window sees: the card's programs are
// translated by a service of the system, which is out of reach once the helper is closed in.
static bool rehearse(std::string &error) {
  bool really = windowed;
  windowed = false;
  float corners[3 * 9] = {};
  uint32_t indices[3] = {0, 1, 2};
  buffers[1] = {filled((const char *)corners, sizeof corners, BufferUsage::Vertex), filled((const char *)indices, sizeof indices, BufferUsage::Index)};
  textures[1] = textureOf(4, 4, 3, std::string(64, '\xff').data());
  std::string data(frameBytes, '\0'), out;
  float on = 1;
  data.replace(480, 4, (const char *)&on, 4);
  uint32_t count = 8;
  data.append((const char *)&count, 4);
  for (uint32_t k = 0; k < count; k++) {
    Draw d = {};
    d.pipeline = (k & 3) | 4;
    d.mesh = 1;
    d.texture = k >> 2;
    d.count = 1;
    d.indices = 3;
    data.append((const char *)&d, sizeof d);
  }
  data.append(44, '\0');
  bool done = frame(-1, 64, 64, data, out, error) && picture(-1, out, error);
  for (auto &one : views) emptied(one.second);
  views.clear();
  buffers.clear();
  textures.erase(1);
  windowed = really;
  return done;
}

// The last frame of a view: rows from the top, red, green, blue, 255.
static bool picture(int64_t which, std::string &bytes, std::string &error) {
  auto found = views.find(which);
  if (found == views.end() || !found->second.alone) { error = "no frame to read"; return false; }
  const View &view = found->second;
  uint32_t row = (view.width * 4 + 255) / 256 * 256;
  Buffer read = bufferOf((uint64_t)row * view.height, BufferUsage::MapRead | BufferUsage::CopyDst);
  CommandEncoder encoder = device.CreateCommandEncoder();
  TexelCopyTextureInfo from{};
  from.texture = view.alone;
  TexelCopyBufferInfo to{};
  to.buffer = read;
  to.layout.bytesPerRow = row;
  to.layout.rowsPerImage = view.height;
  Extent3D size{view.width, view.height, 1};
  encoder.CopyTextureToBuffer(&from, &to, &size);
  CommandBuffer commands = encoder.Finish();
  queue.Submit(1, &commands);
  if (!wait(read.MapAsync(MapMode::Read, 0, read.GetSize(), CallbackMode::WaitAnyOnly, [](MapAsyncStatus, StringView) {}))) { error = "the frame cannot be read"; return false; }
  const char *pixels = (const char *)read.GetConstMappedRange(0, read.GetSize());
  if (!pixels) { error = "the frame cannot be read"; return false; }
  bytes.resize((size_t)view.width * view.height * 4);
  for (uint32_t y = 0; y < view.height; y++) {
    for (uint32_t x = 0; x < view.width; x++) {
      const char *in = pixels + (size_t)y * row + x * 4;
      char *out = &bytes[((size_t)y * view.width + x) * 4];
      out[0] = in[2]; out[1] = in[1]; out[2] = in[0]; out[3] = (char)255;
    }
  }
  return true;
}

// What std/scene/device asks for:
//   1 begin: `data` is the window's name, a line's end and the shader; bytes: a 1 when the
//     processor draws, in place of a graphics card
//   2 a mesh a: b bytes of corners, then its indices
//   3 a crowd a: places
//   4 a texture a: b its width, height and how it is sampled (32, 16 and 16 bits), its pixels
//   5 a frame of view a: b its width and height (32 bits each); bytes: the card's time
//   6 the last frame of view a, its pixels (without a window only)
//   7 buffer a is not used any more; 8 the same of a texture; 9 of a view and its frames
extern "C" bool gpuDo(int64_t op, int64_t a, int64_t b, const std::string &data, std::string &bytes, std::string &error) {
  static std::mutex one;
  std::lock_guard<std::mutex> lock(one);
  if (op == 1) {
    size_t line = data.find('\n');
    bool software = false;
    if (!begin(data.substr(0, line), data.substr(line + 1), software, error)) return false;
    bytes.assign(1, software ? 1 : 0);
  } else {
    if (!device) { error = "the graphics card is not open"; return false; }
    Watched watched;
    switch (op) {
      case 2:
        buffers[a] = {filled(data.data(), (uint64_t)b, BufferUsage::Vertex), filled(data.data() + b, data.size() - (size_t)b, BufferUsage::Index)};
        break;
      case 3:
        buffers[a] = {filled(data.data(), data.size(), BufferUsage::Vertex), Buffer()};
        break;
      case 4: textures[a] = textureOf((uint32_t)(b >> 32), (uint32_t)((b >> 16) & 0xFFFF), (int)(b & 3), data.data()); break;
      case 5: if (!frame(a, (uint32_t)(b >> 32), (uint32_t)(b & 0xFFFFFFFF), data, bytes, error)) return false; break;
      case 6: if (!picture(a, bytes, error)) return false; break;
      case 7: buffers.erase(a); break;
      case 8: textures.erase(a); break;
      case 9:
        if (views.count(a)) emptied(views[a]);
        views.erase(a);
        break;
      default: error = "unknown operation"; return false;
    }
  }
  std::lock_guard<std::mutex> hold(wrongLock);
  error = wrong;
  wrong.clear();
  return error.empty();
}
