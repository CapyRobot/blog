---
title: Structuring a C++ Application - Putting the Graph to Work
id: putting-the-graph-to-work
date: 2027-01-05
tags:
 - C++
 - keel
enable_comments: true
description: "Once the structure is declared, the component graph comes for free: keep it honest in CI, draw it, and use it to cut boot time."
---

1. {% post_link keel_1 %}
2. {% post_link keel_2 %}
3. {% post_link keel_3 %}
4. {% post_link keel_4 %}
5. ► {% post_title %}

---

The previous posts declared the structure of an application in its types: the components, what each one uses, and one composition root that lists them. That's a graph, and the compiler already checks it on every build. This post is about what else it's good for, once it's there: keeping it honest in CI, drawing it, and using it to cut boot time.

In case you skipped the previous posts, I built [keel](https://github.com/mcreduardo/keel), a library for application composition with type-checked dependencies. An application is made of *components*: coarse objects that live as long as the application and have a lifecycle. One place, the *composition root*, lists them and owns them, and each component declares what it uses in its class, checked by the compiler.

The examples use a `telemetryd` variant with three devices (`Imu`, `Gps`, `Baro`) instead of one `DeviceManager`, and an `Uplink` that connects to the collector.

## Keeping the Graph Honest in CI

A graph you check once is a graph that drifts. The graph is already checked on every build, for the things keel knows about: a missing dependency, an undeclared use, a cycle. That's the floor. Three more checks cost little and catch what the floor doesn't.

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
constexpr bool dependsOn = false;
template <class C, class D, class... Entries>
constexpr bool dependsOn<C, D, keel::uses<Entries...>> = (std::is_same_v<D, Entries> || ...);

static_assert(!dependsOn<Exporter, Imu> && !dependsOn<Exporter, Gps> && !dependsOn<Exporter, Baro>,
              "Exporter talks to the Aggregator, never to a device");
static_assert(!dependsOn<Aggregator, Uplink>, "Aggregator doesn't know how data leaves the box");
```

Add `Imu` to `Exporter`'s `dependencies`, and the build stops:

```bash
telemetryd-boot.cpp:168:15: error: static assertion failed due to requirement
'!dependsOn<Exporter, Imu>': Exporter talks to the Aggregator, never to a device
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
        run: ./tools/check-graph.sh
```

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

One line, readable by anyone. Maybe the edge is fine and the author commits the new snapshot. Maybe the reviewer asks why the IMU now waits for a GPS fix.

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
for (std::string_view name : Telemetryd::init_order())
    logger.info(std::string(name));
```

`init_order()` is `constexpr`, so it costs nothing, and it makes a startup log from the field answer "what came up before what?" without access to the source. Because the order is known at compile time, a test can also `static_assert` on it.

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
using Telemetryd = keel::app<Parts,
                             keel::stages<keel::start_stop>,
                             keel::own_thread<Imu, Gps, Baro, Uplink>>;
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

From 746 ms to 333 ms, on the same laptop. The boot now takes about as long as the slowest chain, `Config → Logger → Gps → Aggregator → Exporter`, instead of the sum of everything.

The sequential run is the same binary with `keel::disable_async_for_debugging` passed as the app's first constructor argument. It runs every component on the calling thread, in construction order, as if none had a thread of its own. That's handy beyond benchmarks: when a startup bug smells like a race, turn async off and see whether it goes away.

The scheduling is driven by dependencies, not by levels: each listed component starts as soon as everything it's ordered after has finished, and the calling thread constructs the other components meanwhile. Stages such as `start()` still begin only after every constructor has finished, and everything goes down and is destroyed in reverse, as always; a listed component's stages and destructor run on its own thread. (`keel::parallel` is the other policy: every independent component at the same time, on a pool of threads.)

Remember the `Imu -> Gps` edge from the graph snapshot? Here's its price. With the IMU waiting for the GPS, the two can't overlap anymore, and construction takes about 450 ms instead of about 330 ms (452–458 ms over four runs). A one-line change in a component's `dependencies`, 120 ms of boot. **An edge in the graph is a constraint on the schedule**, which is why I want every new one to show up in review.

You can try it yourself on [Compiler Explorer](https://godbolt.org/z/YPvW8fdxq).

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

Agents copy the structure they find. Ask one for a feature in a codebase with a god class, and you'll get a bigger god class. Ask it in a codebase with a service locator, and you'll get one more lookup, buried in a function body where no reviewer looks for a dependency. **The structure you have is the prompt you didn't write.**

Declared, compiler-checked dependencies are guardrails an agent can't quietly bypass. One that reaches for a component it hasn't declared gets a compile error, and the only way forward is to add it to its `dependencies`, where a reviewer sees it. An architecture rule written as a `static_assert` fires in the build, where the agent works, with the rule's reason in the message. A wiki page doesn't.

The graph diff makes its edges reviewable. An agent can produce a large, plausible change in minutes, and that's exactly where reviewers get tired. A one-line diff in the graph snapshot (`+Imu -> Gps`) is the part of that change that alters the architecture, isolated and in plain words.

The composition root is context that fits on one screen. An agent, like a new team member, has to build a picture of the application before changing it. The composition root and the components' declarations are that picture, in a few dozen lines, without inferring the wiring from call sites.

None of this makes review optional. An agent can also edit the `static_assert`, or update the snapshot to make CI green. That's why those files should be few, small, and owned. Changes to the composition root, the rules and the graph snapshot are the ones I'd route to a human reviewer every time, however the change was written.

On most code review systems, that's a `OWNERS`/`CODEOWNERS` file. Give those few files an owner, and every change to them waits for that owner's review:

```
# CODEOWNERS: the files that define the architecture.
/src/main.cpp                  @your-org/architecture   # the composition root
/src/architecture_rules.hpp    @your-org/architecture   # the static_assert rules
/telemetryd-boot.edges         @your-org/architecture   # the graph snapshot
/tools/check-graph.sh          @your-org/architecture   # the check itself
/.github/                      @your-org/architecture   # CI, and this file
```

Own the check and the CI workflow too, not just what they check. A snapshot nobody can change without review doesn't help if the step that compares it can be deleted. On GitHub, the owners' review is only required once branch protection turns on "Require review from Code Owners".

## Key Takeaways

A graph you check once drifts. Guard every shipped variant, write architecture rules as `static_assert`s, and diff a snapshot of the graph in every pull request. Draw the graph from the code with `to_dot()`, so the picture can't go out of date. And measure boot before you parallelize it: give the few slow, thread-safe components a thread of their own, and remember that every edge is a constraint on the schedule.

The complete boot-time example is on [Compiler Explorer](https://godbolt.org/z/YPvW8fdxq). Run it with `--sync` to see the sequential boot, or with `--dot` to print the graph.

keel is on [GitHub](https://github.com/mcreduardo/keel). Use it, contribute to it, or tell me why it sucks.

Every application has this graph. The difference is whether anyone can read it.
