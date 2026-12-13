---
title: Structuring a C++ Application - What the Linker Does to Your Architecture
id: what-the-linker-does-to-your-architecture
date: 2026-12-13
tags:
 - C++
enable_comments: true
description: "The physical side of a component graph: libraries and the linker, keeping the graph honest in CI, drawing it, and cutting boot time with it."
---

1. {% post_link keel_1 %}
2. {% post_link keel_2 %}
3. {% post_link keel_3 %}
4. {% post_link keel_4 %}
5. ► {% post_title %}
6. `... WIP ...`

---
<!--
OPEN ITEMS (draft 1, 2026-11-11)
- [ ] Title. Working title used below; alternatives in outline.md.
- [ ] Compiler Explorer: paste the block in "Boot Time: Measure, Then Parallelize" into godbolt.org (fixed Clang version,
      -std=c++20, add -pthread if it complains), add "--sync" as an execution argument for
      the second run, and put the short link where the TODO says.
- [ ] Linker demos (examples/linker/, examples/shared/): put them in a gist or a small repo
      and link them in "What the Linker Does to Your Components" (TODOs there). Both have a build.sh; outputs quoted below
      are from macOS (Apple clang 17, arm64). Run once on Linux before publishing; the
      Linux flag is in build.sh but its output isn't quoted.
- [ ] Re-run every example against the released keel tag before publishing (STYLE.md);
      numbers below are from keel 0.3 before its tag (the godbolt include names v0.3.0).
- [ ] Windows: one sentence on /WHOLEARCHIVE only. Decide whether to say more (DLL
      exports, keel's type ids across DLLs: not verified). Outline open question.
- [ ] Drepper link: the URL returns a PDF, but I couldn't read its title to verify it.
      Open it before publishing.
- [ ] The interfaces/variants/testing post (post 4, still a draft) covers composition guards (require_valid per variant); "Guard every variant" here only
      recalls them in two sentences. Check that the two posts agree once that post is final.
- [ ] "Architecture for the Age of AI Agents": no sources, no numbers, on purpose. Check that it reads as
      grounded, not as hype.
-->

@ai-comment Split proposal (~3.6k words of prose plus a ~220-line listing): (1) "What the linker does to your architecture" = intro + "Two Graphs, and When One of Them Is Lying" + "What the Linker Does to Your Components"; (2) "Keeping the graph honest" = "Keeping the Graph Honest in CI" + "Drawing the Graph" + "Architecture for the Age of AI Agents"; (3) "Boot time is a graph problem" = "Boot Time: Measure, Then Parallelize" with the Compiler Explorer example. If you split, (3) needs a one-line setup for the `Imu -> Gps` edge it refers back to; (2) and (3) could also stay together as one post.



The structure of an application lives in its types, but nobody ships a type list. You ship libraries, object files and a binary, and the build has a graph of its own. The two graphs drift apart quietly, and the linker is very good at punishing that. Your architecture diagram is a wish; your link line is the truth.

This post is about the physical side: how the component graph maps onto libraries, what the linker does to components that register themselves, how to keep the graph honest in CI, how to draw it, and how to use it to cut boot time.

In case you skipped the previous posts, I built [keel](https://github.com/mcreduardo/keel), a library for application composition with type-checked dependencies. An application is made of *components*: coarse objects that live as long as the application and have a lifecycle. One place, the *composition root*, lists them and owns them, and each component declares what it uses in its class, checked by the compiler.

---

## Two Graphs, and When One of Them Is Lying

When I introduced components, I borrowed John Lakos's discipline from [*Large-Scale C++ Software Design*](https://www.informit.com/store/large-scale-c-plus-plus-software-design-9780201633627) and applied it to a different graph. Lakos's components are files: a `.h`/`.cpp` pair, grouped into libraries, with an edge wherever one needs the other to compile or link. Ours are runtime objects with a lifecycle, with an edge wherever one uses the other.

Every real application has both graphs:

- The runtime graph: components and the dependencies they declare. keel reads it from the types, orders startup by it, and can print it.
- The physical graph: source files, libraries and executables, and who includes and links whom. Your build system knows it, in a form nobody reads.

They aren't the same graph, and they shouldn't be. One library can hold several components, and a component's library also depends on plain code that isn't a component at all. But they should agree. My rule of thumb:

> A component lives in a library that depends only on the libraries of the components it declares, plus plain code below them. When the two graphs disagree, one of them is lying.

The rule also covers a library that ships a component: when the component needs something from the application, it depends on an interface the library declares itself, and the application provides that interface with a small adapter component. The library then depends on nothing above it.

Here are both graphs of a `telemetryd` variant I'll use for the rest of the post. It has three devices (`Imu`, `Gps`, `Baro`) instead of one `DeviceManager`, and an `Uplink` that connects to the collector:

![Two graphs of telemetryd: on the left the runtime graph of eight components, on the right the library graph, with a red edge from libdevices to libuplink that has no runtime edge behind it](/images/posts/keel_5/runtime-vs-libraries.svg)
<!-- diagram source: runtime-vs-libraries.dot (hand-written; render: dot -Tsvg runtime-vs-libraries.dot -o runtime-vs-libraries.svg) -->

Every library edge has a runtime edge behind it, except the red one. Someone in `libdevices` needed the collector's default port for a log line and included `uplink.hpp` to get it. No device uses the uplink at runtime. The build now says otherwise.

The physical graph is lying here, and it costs you: you can't build or test the devices without the uplink and whatever it drags in (TLS, sockets). Lie the other way, a runtime use with no physical edge behind it, and you get the classic link error, or worse, a link that works today because of an accident of link order. The fix is always the same: decide which graph is right, and make the other one match.

The runtime graph is the easier one to trust, because the compiler checks it. So I treat it as the reference and make the build follow it, not the other way around.

## What the Linker Does to Your Components

### Self-registration: the component that isn't there

A popular way to avoid writing a composition root is to let components register themselves. Each implementation has a static object in its `.cpp` whose constructor adds a factory to a global registry, before `main()` runs. `main()` looks the factory up by name, from the config, and never mentions the concrete type. It looks elegant: add a file, get a feature.

```cpp
// http_exporter.cpp, in libexporters.a
namespace {
class HttpExporter : public Exporter {
public:
    void send(double mean) override { std::printf("http: POST mean=%.1f\n", mean); }
};

// Runs before main(), if the linker keeps this object file.
const ExporterRegistrar registrar("http", [] { return std::make_unique<HttpExporter>(); });
}  // namespace
```

Put `http_exporter.cpp` and `file_exporter.cpp` in a static library, link it the obvious way, and run it:

```bash
$ clang++ build/main.o build/libexporters.a -o build/telemetryd
$ ./build/telemetryd http
registered exporters:
telemetryd: no exporter named 'http'
```

Both exporters are gone. No error, no warning. The code is in the library; it just isn't in the program.

That's not a linker bug. A static library is an archive of object files, and the linker pulls an object file out of it only if it defines a symbol that something already in the link needs. Nothing refers to `http_exporter.o`: the whole point of self-registration is that nobody names `HttpExporter`. So the linker never pulls it in, and the static `registrar` never runs. The same code works when the `.cpp` files are compiled straight into the executable, which is why this bug tends to appear the day someone moves the code into a library.

The usual fix is to tell the linker to take everything:

```bash
$ clang++ build/main.o -Wl,-force_load,build/libexporters.a -o build/telemetryd-whole
$ ./build/telemetryd-whole http
registered exporters: file http
http: POST mean=21.0
```

On Linux the flag is `-Wl,--whole-archive libexporters.a -Wl,--no-whole-archive` ([GNU ld](https://sourceware.org/binutils/docs/ld/Options.html)), and MSVC has [`/WHOLEARCHIVE`](https://learn.microsoft.com/en-us/cpp/build/reference/wholearchive-include-all-library-object-files).

<!-- TODO: link the complete demo (examples/linker/, with build.sh) in a gist or repo -->

It works, but it's a linker-level patch for a design that hides which components the program contains. Every target that links the library has to remember it, including the test binaries. Everything in the archive now ships, used or not. And the registry is filled by static constructors, so the order in which registrations run across translation units is unspecified: that's the [static initialization order fiasco](https://isocpp.org/wiki/faq/ctors#static-init-order), waiting for the first registrar that touches another global.

The flag treats the symptom. The disease is that nothing in the program says what the program is made of.

### An explicit composition root fixes the whole class

Now the same situation with components and a composition root. The components live in a static library, `libtelemetry.a`, and `main()` lists them:

```cpp
// main.cpp: the composition root names every component, so the linker keeps them.
#include "http_exporter.hpp"
#include "logger.hpp"

#include <keel.hpp>

using Telemetryd = keel::app<keel::composition<HttpExporter, Logger>>;

int main() { return keel::run<Telemetryd>(&HttpExporter::run); }
```

```bash
$ clang++ -std=c++20 -I<keel> -pthread composed/main.cpp build/libtelemetry.a -o build/telemetryd-composed
$ ./build/telemetryd-composed
[info] http exporter up
[info] http: POST mean=21.0
```

No flags. `main()` names `HttpExporter`, so it constructs one and calls its `run()`, so it needs both, so the linker pulls in `http_exporter.o`. The library also contains a `FileExporter` that this program doesn't compose, and that one is left out, which is exactly right:

```bash
$ nm -C build/telemetryd-composed | grep -oE '(HttpExporter|FileExporter|Logger)::[A-Za-z]+' | sort -u
HttpExporter::HttpExporter
HttpExporter::run
Logger::info
```

**When `main()` names every component, the linker's rules and your architecture agree.** What's referenced is linked, and what's composed is referenced. There's no flag to forget, and no order of static constructors to worry about, because nothing registers itself.

<!-- TODO: same gist or repo as above (examples/linker/composed/) -->

If you need to choose an implementation from configuration, choose among types the composition root already names (a `keel::choice` lists its options and builds only the one picked). That keeps the choice visible and the linker on your side.

### Shared libraries: one type, two identities

Shared libraries bring their own surprise. A type's identity is something the program has to agree on across every shared object: RTTI does it with `type_info` objects, and relies on the dynamic linker merging them into one per type. If a library hides its symbols, it keeps a private copy, and the same type gets two identities. (keel doesn't need RTTI, and has nothing to merge: it resolves every dependency at compile time and hands it to the constructor.)

Here's a component in a shared library. The class is exported, so `main()` can construct it, and its constructor is compiled into the library. It can't find its device, so it throws a `SensorError`, an exception type defined in the header, like most:

```cpp
// sensor.hpp
#define SENSOR_API __attribute__((visibility("default")))

class Logger;

struct SensorError : std::runtime_error {
    using std::runtime_error::runtime_error;
};

class SENSOR_API Sensor {
public:
    using dependencies = keel::uses<Logger>;
    explicit Sensor(dependencies d);  // in sensor.cpp, in libsensor: logs, then throws SensorError
};
```

Build `libsensor` twice, once with default visibility and once with `-fvisibility=hidden`, which many projects use to keep their shared libraries' interfaces small. `main()` composes `keel::composition<Sensor, Logger>` in both cases, and catches `const SensorError&` before `const std::exception&`:

```bash
== libsensor built with -fvisibility=default
[info] probing /dev/sensor0
sensor error: no device at /dev/sensor0
== libsensor built with -fvisibility=hidden
[info] probing /dev/sensor0
error: no device at /dev/sensor0
```

The component works in both builds: `Sensor` gets its `Logger`, and keel rolls back and rethrows the exception unchanged. But with hidden visibility, `catch (const SensorError&)` misses it. Inside `libsensor`, `SensorError`'s `type_info` is the library's own hidden copy, and `main()` looks for the other one. The compiler was happy, because each translation unit is fine on its own; the disagreement exists only after the dynamic linker has done its job. A `dynamic_cast` across the boundary fails the same way, by returning `nullptr`.

<!-- TODO: link examples/shared/ (build.sh) in the same gist or repo -->

The rules I follow:

- Keep types that cross a shared-library boundary at runtime (exceptions, anything you `dynamic_cast` or `typeid`) at default visibility, or export them explicitly.
- Prefer one composition root that sees every component type. Shared libraries are a deployment choice; the composition should not depend on it.
- Never link the same static library into two shared objects that end up in one process. Each gets its own copy of every global and every per-type variable, which is an ODR violation that usually compiles, links and runs, until the two copies disagree. Ulrich Drepper's [*How To Write Shared Libraries*](https://www.akkadia.org/drepper/dsohowto.pdf) is still the reference on visibility and what the dynamic linker does.

@ai-comment The shared-library demo is verified on macOS only. On Linux the mechanism is the same (hidden symbols are not interposed), but run examples/shared/build.sh there before claiming it in the text.

### Link order follows the graph

The physical graph also shows up on the link line. With a traditional Unix linker, a static library has to come after the libraries and objects that use it, because the linker resolves symbols in one pass, in order. (Apple's linker is more forgiving.) So on Linux, a correct link line is a topological order of the library graph, top to bottom.

That's Lakos's levelization, seen from the linker: if the library graph is acyclic, there is an order that works, and it's the same order a build system derives when you declare the library dependencies. If you need `--start-group ... --end-group`, or the same library twice on the line, the linker is telling you about a cycle in your design. And, by the rule of thumb above, either the runtime graph has the same cycle (keel would refuse to compile it), or the physical graph is lying.

@ai-comment "Apple's linker is more forgiving" is from memory (ld64 searches archives regardless of their position). Accurate as far as I know, but no source linked; drop the parenthesis if you'd rather not claim it.

## Keeping the Graph Honest in CI

A graph you check once is a graph that drifts. The runtime graph is already checked on every build, for the things keel knows about: a missing dependency, an undeclared use, a cycle. That's the floor. Three more checks cost little and catch what the floor doesn't.

### Guard every variant

An earlier post covered composition guards, so only the short version here: put a `static_assert(keel::require_valid<...>)` for each composition you ship next to the compositions, so a variant that no binary in your local build uses still can't rot. A library that ships components but no application can check each of them on its own, with `static_assert(keel::component<Imu>)`: declarations and constructor, no composition needed.

```cpp
// Every variant we ship, checked even if no binary in this build uses it.
using Parts = keel::composition<Exporter, Aggregator, Uplink, Imu, Gps, Baro, Logger, Config>;
static_assert(keel::require_valid<Parts>);
```

### Write your architecture rules down, as code

keel checks that the graph is *consistent*. It can't know that it's *right*. Your team has rules that keel has never heard of: "the exporter talks to the aggregator, never to a device", "business logic doesn't know how data leaves the box". Usually they live in a wiki page, which nobody reads at the moment they break the rule.

Since the dependencies are types, a rule is a `static_assert`. Four lines read the declared list from a component's `dependencies`:

```cpp
// Whether component C lists D in its dependencies.
template <class C, class D, class = typename C::dependencies>
constexpr bool declares = false;
template <class C, class D, class... Entries>
constexpr bool declares<C, D, keel::uses<Entries...>> = (std::is_same_v<D, Entries> || ...);

static_assert(!declares<Exporter, Imu> && !declares<Exporter, Gps> && !declares<Exporter, Baro>,
              "Exporter talks to the Aggregator, never to a device");
static_assert(!declares<Aggregator, Uplink>, "Aggregator doesn't know how data leaves the box");
```

Add `Imu` to `Exporter`'s `dependencies`, and the build stops:

```bash
telemetryd-boot.cpp:168:15: error: static assertion failed due to requirement
'!declares<Exporter, Imu>': Exporter talks to the Aggregator, never to a device
```

The rule sits in the code, runs on every build, and explains itself in the error. It only sees direct, required dependencies as written (a `keel::optional<Imu>` is a different entry), so keep rules simple. If you need "nothing in this layer reaches that layer, even transitively", that's the next check's job.

### Snapshot the graph, and diff it in review

The last check is the one I'd add first. Generate the graph on every build, keep a copy in the repository, and fail CI when they differ. A new edge then has to be committed explicitly, and it shows up in the pull request where a reviewer can see it.

`app.to_dot()` gives you the graph, but its node ids are positions (`n3 -> n4`), which make an unreadable diff. The composition gives you the same graph as data: `Parts::result()` is computed at compile time, with the components' names and the edges between them, and needs no app. So the program prints each edge as a line of names, without constructing anything:

```cpp
if (mode == "--edges") {  // the graph as compile-time data: no app, nothing constructed
    constexpr auto graph = Parts::result();
    constexpr const char* kinds[] = {"", " [optional]", " [after]", " [all]", " [optional all]", " [after all]"};
    for (const keel::edge& e : graph.edges) {
        const std::string_view from = graph.nodes[e.from].name, to = graph.nodes[e.to].name;
        std::printf("%.*s -> %.*s%s\n", static_cast<int>(from.size()), from.data(), static_cast<int>(to.size()),
                    to.data(), kinds[static_cast<int>(e.kind)]);
    }
    return 0;
}
```

And the check sorts them and compares:

```bash
#!/bin/sh
# check-graph.sh: regenerate the graph and compare it with the committed snapshot.
set -eu
clang++ -std=c++20 -O2 -I"$KEEL_INCLUDE" -pthread telemetryd-boot.cpp -o build/telemetryd-boot

# One "From -> To [kind]" line per edge, sorted, so the diff doesn't depend on construction order.
./build/telemetryd-boot --edges | sort > build/graph.edges

diff -u telemetryd-boot.edges build/graph.edges
```

And in CI, one step:

```yaml
      - name: Check the component graph
        run: blog/04-physical-design-and-tooling/examples/check-graph.sh
```

@ai-comment The path in the YAML step is this repo's; in the post it may read better as a generic `./tools/check-graph.sh`. Your call.

Now someone decides the IMU's timestamps need GPS time, and adds `Gps` to `Imu`'s `dependencies`. It compiles; nothing in keel objects, and none of my rules forbid it. CI fails with:

```diff
--- telemetryd-boot.edges
+++ build/graph.edges
@@ -9,6 +9,7 @@
 Gps -> Config
 Gps -> Logger
 Imu -> Config
+Imu -> Gps
 Imu -> Logger
 Logger -> Config
 Uplink -> Config
```

One line, readable by anyone. Maybe the edge is fine and the author commits the new snapshot. Maybe the reviewer asks why the IMU now waits for a GPS fix. Hold on to that question; the section on boot time puts a number on it.

## Drawing the Graph

`app.to_dot()` returns the graph in [Graphviz](https://graphviz.org/)'s DOT format. Render it with `dot -Tsvg graph.dot -o graph.svg`, and you have a diagram that can't be out of date, because it's printed by the program it describes:

```cpp
if (mode == "--dot") {
    Telemetryd app;  // constructs every component
    std::fputs(app.to_dot().c_str(), stdout);
    return 0;
}
```

This is the `telemetryd` variant from above, straight from `to_dot()`:

![telemetryd's dependency graph as printed by to_dot(): Exporter depends on Aggregator and Uplink; Aggregator on Imu, Gps, Baro and Logger; the devices and Uplink are marked "own thread" and depend on Config and Logger](/images/posts/keel_5/telemetryd-boot.svg)
<!-- diagram source: telemetryd-boot.dot (generated: ./telemetryd-boot --dot > telemetryd-boot.dot; render: dot -Tsvg telemetryd-boot.dot -o telemetryd-boot.svg) -->

There is one box per component, listed in construction order, and arrows point from a component to what it depends on, so the construction order reads right to left. The box says what the component is (here, the devices and the uplink have a thread of their own), and the style of the arrow says what kind of edge it is: plain for a required dependency, dashed for `optional`, dotted for `after`.

Two habits I'd recommend. Commit the rendered graph next to the composition root's documentation and regenerate it with the snapshot, so the picture in the README is the graph in the code. And print `init_order()` at startup:

```cpp
for (std::string_view name : Telemetryd::init_order()) logger.info(std::string(name));
```

`init_order()` is `constexpr`, so it costs nothing, and it makes a startup log from the field answer "what came up before what?" without access to the source. Because the order is known at compile time, a test can also `static_assert` on it.

@ai-comment The init_order() logging snippet is illustrative and not in examples/telemetryd-boot.cpp. Add it there if you'd like every listing to come from a compiled file.

## Boot Time: Measure, Then Parallelize

Boot time is where the graph pays for itself in a way a manager notices. Devices take time to open, a GPS takes time to get a fix, a TLS handshake takes a few round trips. Every embedded or edge product I've worked on had a boot budget, and the first version usually missed it.

### Measure first

Don't guess which component is slow. Every keel app records how long each lifecycle step took, with `std::chrono::steady_clock`:

```cpp
Telemetryd app;  // constructs every component
// ...
for (const keel::timing& t : app.timings()) {
    if (t.step != keel::step::construct) continue;
    std::printf("  %-10.*s %6.1f ms\n", static_cast<int>(t.component.size()), t.component.data(),
                Ms(t.duration).count());
}
```

Each `keel::timing` has the component's name, the step (`construct`, `up`, `down` or `destroy`) and, for `up` and `down`, the stage's name, the duration, and whether the call failed. Recording is always on and doesn't allocate once the app's constructor has reserved room for it, so you can leave it in production builds and ship the numbers with your telemetry.

In the example, sleeps stand in for the hardware: 120 ms to open the IMU, 300 ms for a GPS fix, 80 ms to calibrate the barometer, 200 ms for the uplink's handshake. Everything runs on the main thread, in construction order:

```
construction timings (in the order the constructors finished):
  Config        6.3 ms
  Logger        2.5 ms
  Uplink      205.1 ms
  Imu         123.8 ms
  Gps         305.0 ms
  Baro         85.0 ms
  Aggregator   12.5 ms
  Exporter      6.3 ms
construction took 746 ms
```

These are real measurements, from one run on my laptop. Take them as an illustration: `sleep_for` overshoots by a few milliseconds, and your devices aren't sleeps. The shape is what matters: four slow components, none of which depends on another, waiting in line.

### Then parallelize, from the graph

The graph already knows that `Imu`, `Gps`, `Baro` and `Uplink` don't depend on each other, so let them initialize at the same time. In keel, where components run is a decision of the application, not of a component. `Gps` doesn't change; it does its slow work in its constructor:

```cpp
class Gps {
public:
    using dependencies = keel::uses<Config, Logger>;
    explicit Gps(dependencies d) {
        work("Gps", 300);  // wait for a fix
        d.get<Logger>().info("fix on " + d.get<Config>().devicePath("gps0"));
    }
    double read() const { return 20.0; }
};
```

The composition root gives it, and `Imu`, `Baro` and `Uplink`, a thread of their own, with the app's execution policy:

```cpp
using Telemetryd = keel::app<Parts, keel::stages<keel::start_stop>, keel::own_thread<Imu, Gps, Baro, Uplink>>;
```

Nothing else changes: not the components, not the rest of the composition root.

```
construction timings (in the order the constructors finished):
  Config        6.3 ms
  Logger        2.5 ms
  Baro         82.8 ms
  Imu         125.0 ms
  Uplink      200.7 ms
  Gps         305.0 ms
  Aggregator   12.5 ms
  Exporter      6.3 ms
construction took 333 ms
```

From 746 ms to 333 ms, on the same laptop (four runs of each: 743–747 ms and 331–333 ms). The boot now takes about as long as the slowest chain, `Config → Logger → Gps → Aggregator → Exporter`, instead of the sum of everything.

The sequential run is the same binary with `keel::disable_async_for_debugging` passed as the app's first constructor argument. It runs every component on the calling thread, in construction order, as if none had a thread of its own. That's handy beyond benchmarks: when a startup bug smells like a race, turn async off and see whether it goes away.

The scheduling is driven by dependencies, not by levels: each listed component starts as soon as everything it's ordered after has finished, and the calling thread constructs the other components meanwhile. Stages such as `start()` still begin only after every constructor has finished, and everything goes down and is destroyed in reverse, as always; a listed component's stages and destructor run on its own thread. (`keel::parallel` is the other policy: every independent component at the same time, on a pool of threads.)

Remember the `Imu -> Gps` edge from the graph snapshot? Here's its price. With the IMU waiting for the GPS, the two can't overlap anymore, and construction takes about 450 ms instead of about 330 ms (452–458 ms over four runs). A one-line change in a component's `dependencies`, 120 ms of boot. **An edge in the graph is a constraint on the schedule**, which is why I want every new one to show up in review.

<!-- TODO: copy and paste this to Compiler Explorer (godbolt.org), compiler: a fixed Clang version, flags: -std=c++20, then add the short link here -->
```cpp
// telemetryd-boot: telemetryd with slow devices, to measure boot time and cut it with
// keel::own_thread. The sleeps stand in for hardware: opening the IMU, waiting for a GPS
// fix, a TLS handshake with the collector.
//
// Build: Compiler Explorer, -std=c++20 (add -pthread on Linux if needed)
// Run:   ./telemetryd-boot            devices and uplink open on threads of their own
//        ./telemetryd-boot --sync     everything on the main thread, in construction order
//        ./telemetryd-boot --dot      print the dependency graph (Graphviz DOT)
//        ./telemetryd-boot --edges    print the graph's edges by name, one per line
//
// Every component uses every dependency it declares: remove one from its `dependencies`
// and the d.get<T>() that uses it stops compiling.

#include <https://raw.githubusercontent.com/mcreduardo/keel/refs/tags/v0.3.0/keel.hpp>

#include <algorithm>
#include <chrono>
#include <cstdio>
#include <exception>
#include <mutex>
#include <optional>
#include <string>
#include <string_view>
#include <thread>
#include <type_traits>
#include <vector>

// --- Simulated work, recorded for the timeline at the end ----------------------
using Clock = std::chrono::steady_clock;
using Ms = std::chrono::duration<double, std::milli>;

struct Span {
    std::string component;
    double begin, end;  // ms since boot
};

class Trace {
public:
    void record(std::string_view component, Clock::time_point begin, Clock::time_point end) {
        const std::lock_guard lock(mutex_);
        spans_.push_back({std::string(component), Ms(begin - boot_).count(), Ms(end - boot_).count()});
    }
    std::vector<Span> spans() const {
        const std::lock_guard lock(mutex_);
        return spans_;
    }

private:
    Clock::time_point boot_ = Clock::now();
    mutable std::mutex mutex_;
    std::vector<Span> spans_;
};

Trace trace;

// Pretends to do `ms` of work for `component`, and records when it ran.
void work(std::string_view component, int ms) {
    const auto begin = Clock::now();
    std::this_thread::sleep_for(std::chrono::milliseconds(ms));
    trace.record(component, begin, Clock::now());
}

// --- Components -------------------------------------------------------------------
class Config {
public:
    Config() { work("Config", 5); }  // parse the file
    std::string endpoint() const { return "collector.local:9000"; }
    std::string devicePath(const std::string& device) const { return "/dev/" + device; }
};

// Shared by components that may now be constructed at the same time: thread-safe.
// Writes to stderr, so --dot and --edges print only the graph.
class Logger {
public:
    using dependencies = keel::uses<Config>;
    explicit Logger(dependencies) { work("Logger", 2); }
    void info(const std::string& message) const {
        const std::lock_guard lock(mutex_);
        std::fprintf(stderr, "[info] %s\n", message.c_str());
    }

private:
    mutable std::mutex mutex_;
};

class Imu {
public:
    using dependencies = keel::uses<Config, Logger>;
    explicit Imu(dependencies d) {
        work("Imu", 120);  // open the device, run its self-test
        d.get<Logger>().info("opened " + d.get<Config>().devicePath("imu0"));
    }
    double read() const { return 21.0; }
};

class Gps {
public:
    using dependencies = keel::uses<Config, Logger>;
    explicit Gps(dependencies d) {
        work("Gps", 300);  // wait for a fix
        d.get<Logger>().info("fix on " + d.get<Config>().devicePath("gps0"));
    }
    double read() const { return 20.0; }
};

class Baro {
public:
    using dependencies = keel::uses<Config, Logger>;
    explicit Baro(dependencies d) {
        work("Baro", 80);  // calibrate
        d.get<Logger>().info("calibrated " + d.get<Config>().devicePath("baro0"));
    }
    double read() const { return 22.0; }
};

class Uplink {
public:
    using dependencies = keel::uses<Config, Logger>;
    explicit Uplink(dependencies d) : logger_(d.get<Logger>()) {
        work("Uplink", 200);  // TLS handshake with the collector
        logger_.info("uplink connected to " + d.get<Config>().endpoint());
    }
    void send(const std::string& line) const { logger_.info("uplink: " + line); }

private:
    const Logger& logger_;
};

class Aggregator {
public:
    using dependencies = keel::uses<Imu, Gps, Baro, Logger>;
    explicit Aggregator(dependencies d) : imu_(d.get<Imu>()), gps_(d.get<Gps>()), baro_(d.get<Baro>()) {
        work("Aggregator", 10);
        d.get<Logger>().info("aggregating 3 devices");
    }
    double mean() const { return (imu_.read() + gps_.read() + baro_.read()) / 3.0; }

private:
    const Imu& imu_;
    const Gps& gps_;
    const Baro& baro_;
};

class Exporter {
public:
    using dependencies = keel::uses<Aggregator, Uplink>;
    explicit Exporter(dependencies d) : aggregator_(d.get<Aggregator>()), uplink_(d.get<Uplink>()) {
        work("Exporter", 5);
    }
    void exportOnce() const { uplink_.send("mean=" + std::to_string(aggregator_.mean())); }

private:
    const Aggregator& aggregator_;
    const Uplink& uplink_;
};

// --- The composition root -------------------------------------------------------
using Parts = keel::composition<Exporter, Aggregator, Uplink, Imu, Gps, Baro, Logger, Config>;
using Telemetryd = keel::app<Parts, keel::stages<keel::start_stop>, keel::own_thread<Imu, Gps, Baro, Uplink>>;

// --- Architecture rules, checked on every build ------------------------------------
// Whether component C lists D in its dependencies.
template <class C, class D, class = typename C::dependencies>
constexpr bool declares = false;
template <class C, class D, class... Entries>
constexpr bool declares<C, D, keel::uses<Entries...>> = (std::is_same_v<D, Entries> || ...);

static_assert(!declares<Exporter, Imu> && !declares<Exporter, Gps> && !declares<Exporter, Baro>,
              "Exporter talks to the Aggregator, never to a device");
static_assert(!declares<Aggregator, Uplink>, "Aggregator doesn't know how data leaves the box");

// Every variant we ship, checked even if no binary in this build uses it.
static_assert(keel::require_valid<Parts>);

// --- main ----------------------------------------------------------------------------
int main(int argc, char** argv) try {
    const std::string_view mode = argc > 1 ? argv[1] : "";

    if (mode == "--edges") {  // the graph as compile-time data: no app, nothing constructed
        constexpr auto graph = Parts::result();
        constexpr const char* kinds[] = {"", " [optional]", " [after]", " [all]", " [optional all]", " [after all]"};
        for (const keel::edge& e : graph.edges) {
            const std::string_view from = graph.nodes[e.from].name, to = graph.nodes[e.to].name;
            std::printf("%.*s -> %.*s%s\n", static_cast<int>(from.size()), from.data(), static_cast<int>(to.size()),
                        to.data(), kinds[static_cast<int>(e.kind)]);
        }
        return 0;
    }

    const auto begin = Clock::now();
    std::optional<Telemetryd> app;  // constructing it constructs every component
    if (mode == "--sync") {
        app.emplace(keel::disable_async_for_debugging);  // everything on this thread
    } else {
        app.emplace();  // returns when every constructor has finished, on any thread
    }
    const double initMs = Ms(Clock::now() - begin).count();

    if (mode == "--dot") {
        std::fputs(app->to_dot().c_str(), stdout);
        return 0;
    }

    app->run(&Exporter::exportOnce);

    std::printf("\nconstruction timings (in the order the constructors finished):\n");
    for (const keel::timing& t : app->timings()) {
        if (t.step != keel::step::construct) continue;
        std::printf("  %-10.*s %6.1f ms\n", static_cast<int>(t.component.size()), t.component.data(),
                    Ms(t.duration).count());
    }
    std::printf("construction took %.0f ms\n", initMs);

    // A timeline from the trace: one row per component, one character per 10 ms.
    std::printf("\ntimeline (one character = 10 ms):\n");
    for (const Span& s : trace.spans()) {
        const int from = static_cast<int>(s.begin / 10), to = std::max(from + 1, static_cast<int>(s.end / 10));
        std::printf("  %-10s |%s%s %.0f-%.0f ms\n", s.component.c_str(), std::string(from, ' ').c_str(),
                    std::string(to - from, '#').c_str(), s.begin, s.end);
    }
} catch (const std::exception& e) {
    std::fprintf(stderr, "telemetryd: %s\n", e.what());
    return 1;
}
```

@ai-comment The block above is the complete examples/telemetryd-boot.cpp with the include switched to the v0.3.0 URL (~225 lines). If that's too long for the post body, keep the block in the draft only to make the godbolt link, and show just the link in the published post.

### When things fail in parallel

With several constructors running at once, a failure needs a rule. keel's: nothing new starts, the calls already running finish, and everything that was constructed is rolled back in reverse order. The exception rethrown is the one from the earliest failed component in construction order; any others are dropped, and each one is in `timings()` with `failed` set. Which components get to fail before the others notice depends on timing, which is the honest answer for anything parallel.

### What async asks of you

Async isn't free, and the cost isn't in keel. It's in your code.

- Async is a property of the whole application, and in keel it's declared there. Once any component has a thread of its own, two components with no dependency path between them may run at the same time, the ones on the main thread included. The `Logger` that every device calls from its constructor is now called from four threads at once. In the example it has a mutex; in your code, check.
- Thread affinity. Anything bound to a thread (`thread_local` state, some GPU and SDK contexts, a lock held from constructor to destructor) has to stay on one. `own_thread` keeps a component's whole life, constructor to destructor, on its thread. `keel::parallel` doesn't: a constructor runs on a pool thread, and the destructor on the thread that drives the app. Such components don't belong in a `parallel` app: list them in `own_thread`, or leave them on the main thread, which is the default for a reason.
- The graph orders hooks, not your threads. keel guarantees that a component's constructor runs after its dependencies' constructors have finished. Threads your components start themselves are yours to order and join.

So measure, find the two or three components that dominate, check that their constructor is safe to run on another thread, and give only those a thread of their own. In my experience it's a handful of components, never all of them.

## Architecture for the Age of AI Agents

A growing share of the code in many repositories is now first drafted by coding agents. A few properties of the structure in this series matter more when the author of a change has read only part of the codebase, and agents work like that all the time.

Agents copy the structure they find. Ask one for a feature in a codebase with a god class, and you'll get a bigger god class. Ask it in a codebase with self-registering plugins, and you'll get one more registrar in one more `.cpp`, which works on the agent's machine and vanishes from the release build when someone moves it into a library. **The structure you have is the prompt you didn't write.**

Declared, compiler-checked dependencies are guardrails an agent can't quietly bypass. One that reaches for a component it hasn't declared gets a compile error, and the only way forward is to add it to its `dependencies`, where a reviewer sees it. An architecture rule written as a `static_assert` fires in the build, where the agent works, with the rule's reason in the message. A wiki page doesn't.

The graph diff makes its edges reviewable. An agent can produce a large, plausible change in minutes, and that's exactly where reviewers get tired. A one-line diff in the graph snapshot (`+Imu -> Gps`) is the part of that change that alters the architecture, isolated and in plain words.

The composition root is context that fits on one screen. An agent, like a new team member, has to build a picture of the application before changing it. The composition root and the components' declarations are that picture, in a few dozen lines, without inferring the wiring from call sites.

None of this makes review optional. An agent can also edit the `static_assert`, or update the snapshot to make CI green. That's why those files should be few, small, and owned. Changes to the composition root, the rules and the graph snapshot are the ones I'd route to a human reviewer every time, however the change was written.

@ai-comment Possible concrete tip to add: a CODEOWNERS entry for the composition root, the rules header and the graph snapshot. Left out to keep the section tool-agnostic.

## Key Takeaways

An application has two graphs, the runtime graph of components and the physical graph of libraries, and they should agree: a library depends only on the libraries of the components it declares. When they disagree, one of them is lying. Decide which, and fix the other.

The linker rewards an explicit composition root. When `main()` names every component, the linker keeps exactly what the program uses, with no `--whole-archive` and no static initialization order to worry about. Shared libraries need one identity per type, so keep component types visible across shared objects, and never link one static library into two of them.

A graph you check once drifts. Guard every shipped variant, write architecture rules as `static_assert`s, and diff a snapshot of the graph in every pull request. Draw the graph from the code with `to_dot()`, so the picture can't go out of date. And measure boot before you parallelize it: give the few slow, thread-safe components a thread of their own, and remember that every edge is a constraint on the schedule.

The complete boot-time example is on [Compiler Explorer](https://godbolt.org/) <!-- TODO: short link -->. Run it with `--sync` to see the sequential boot, or with `--dot` to print the graph.

keel is on [GitHub](https://github.com/mcreduardo/keel). Use it, contribute to it, or tell me why it sucks.

Your link line was always the truth. Now the graph can be, too.
