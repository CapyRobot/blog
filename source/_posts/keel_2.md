---
title: Structuring a C++ Application - The order is a graph, not a list
id: the-order-is-a-graph
date: 2026-12-05
tags:
 - C++
 - keel
enable_comments: true
description: Startup and shutdown order is a property of the dependency graph, and a hand-written order is a copy of it that drifts. How declared dependencies let the compiler derive the order, report cycles by name, and roll back a failed startup. Constructors and destructors vs start/stop. Optional and after edges.
---

1. {% post_link keel_1 %}
2. ► {% post_title %}
3. {% post_link keel_3 %}
4. {% post_link keel_4 %}
5. {% post_link keel_5 %}

*Updated 2026-12-12:*
- *The code and the API are updated to keel 0.3.*
- *Added an introduction to custom lifecycle stages.*

---

The order of components can be derived from their declarations: build the dependency graph, sort it, and drop the hand-written order copies that drift. No maintenance burden. Mistakes show up at compile time.

Dependencies aren't all the same. Some are mandatory. Some are optional, used only when available. And sometimes you don't use the other component at all, you just need it initialized first, if it's there.

## Where We Left Off

A quick recap, in case you skipped the first post. If you didn't, you can skip this section.

I built [keel](https://github.com/mcreduardo/keel), a library implementation of the design described in these posts. I use it to write the examples below. The design is simple enough for you to build it yourself.

An application is made of *components*: coarse objects that live as long as the application, own a resource or hide a decision, and have a lifecycle. One place, the *composition root*, lists them and owns them. Each component declares what it uses, as types, and the compiler checks both sides: a component can't reach what it didn't declare, and the application can't leave out what somebody needs.

```cpp
class Logger {
public:
    using dependencies = keel::uses<Config>;
    explicit Logger(dependencies d) : config_(d.get<Config>()) {} // Only compiles because Config is explicitly listed as a dependency
    ...
};
```

The example was `telemetryd`, a small agent that reads samples from a few devices, aggregates them on a worker pool, and exports a summary. Its composition root was one line, with the components in the "wrong" order on purpose:

```cpp
using Telemetryd = keel::app<
    keel::composition<keel::external<CliArgs>, Exporter, Aggregator, WorkerPool, DeviceManager, Logger, Config>>;
```

And it still came up and went down in the right order: the logger first and the worker pool after it, then the reverse on shutdown, every time. I promised to explain how. I also left a warning in that post: if you build this yourself, the easy version keeps the order of the lines, and that rebuilds the bug the whole design was supposed to remove.

That warning is where this post starts. Why is the order of the lines a trap? And if the order doesn't come from the lines, where does it come from?

## The Ordering Trap

Here's a story many of us have seen before in different variations. An application has run fine for months. Then it starts crashing on shutdown, rarely, only on some machines. The change that triggered it touched neither of the components in the stack trace. Someone added a new component at the end of the startup list, or moved a member somewhere else, or refactored a big `init()` in smaller pieces. The crash is in a destructor, or in a thread that is still running after something it uses has been torn down.

When you finally find it, the fix is one line: move a declaration or swap two calls. The answer is usually that it worked by accident or relied on a manual representation of the dependency graph.

Here's a variant I find even more instructive. A component declares a dependency on another, but is listed *before* it in `main()`. It works anyway, because it first touches the dependency in a later phase, after everything is up. Then someone moves one lookup into the earlier phase, which is a perfectly reasonable refactor, and it breaks. Meanwhile, a test harness and a command-line tool build the same components in two other orders, and each one has its own version of the assumption.

This is a possible hand-ordered version of three of `telemetryd`'s components:

```cpp
void runDaemon() {
    Config config;
    Logger logger;
    WorkerPool pool;
    config.init();
    logger.init(config);
    pool.init(config, logger);
    // ... run ...
    // no explicit deinit - deinit happens in the destructor.
    // pool's destructor first, it was constructed last.
    // logger's destructor second, it was constructed second.
}
```

It's correct. `pool` stops using the logger before its destructor runs. Now someone adds an explicit logger deinit to address a backend change.

```cpp
void runDaemon() {
    ...
    Logger logger;
    WorkerPool pool;
    ...
    logger.init(config);
    pool.init(config, logger);
    // ... run ...
    logger.deinit(); // logger is no longer available
}
```

It compiles. With `-Wall -Wextra`, Clang has nothing to say. It runs, too:

```
[error] logger down! worker pool is still trying to write to it!!!
```

Here the logger is a toy that notices; a real one could write into a closed file, or crash.

### Four orders, kept by hand

Why is this so easy to get wrong? Because there isn't one order. There are four: **construction, initialization, start and shutdown**. Construction and initialization go in dependency order. Shutdown goes in reverse, and has its own phases: stop the activity first, then release resources, then destroy. A hand-written version keeps each of these lists separately, in different places, in different styles: member declarations, an `init()` function, a shutdown function, a destructor. Each one is a copy of the same graph, and nothing checks that they agree.

C++ developers have seen this problem before, one level down. The [static initialization order fiasco](https://isocpp.org/wiki/faq/ctors#static-init-order) is the same bug: globals in different translation units depend on each other, and the language gives no order between them. John Lakos warned about it in *Large-Scale C++ Software Design* back in 1996. The standard advice is to avoid the situation: no non-trivial globals that depend on each other, a thin `main()` that creates everything in order. That's good advice, and it moves the problem into `main()`. Which is where we are.

### Shutdown is the hardest half

Startup bugs are loud. Issues usually fail immediately, on every run, on the developer's machine. Shutdown bugs are quiet. Sometimes even irrelevant and ignored.

By the time you shutdown, threads are running, timers are armed, callbacks are registered with things you don't own. A component that is torn down while a thread still uses it doesn't fail deterministically. It fails when the timing lines up, which is rarely on your machine and often in the field. And shutdown code is the least tested code in most applications: tests start the application, check something, and let the process exit.

There's another reason shutdown is harder: it can't really fail. If a database connection fails to close, what do you do? Retry? Abort the shutdown? You're already leaving. That's why keel's `stop()` is `noexcept`, just like destructors. A `stop()` without `noexcept` doesn't compile, and neither does a destructor that may throw. A component whose cleanup can fail handles it itself, or logs it. The framework never has to decide what a half-finished shutdown means, because there is no such thing.

## `start()` and `stop()`: When Activity Begins and Ends

The first post used only the constructor and the destructor, and said that `start()` and `stop()` exist. Here is what they're for.

A component's life has two different pairs of events:

- **Resources.** The constructor acquires resources: opens files and devices, binds sockets, reads settings, keeps its dependencies. The destructor releases them.
- **Activity.** `start()` begins doing things: launches threads, accepts connections, arms timers, sends the first packet. `stop()` ends that activity.

The point of the split is in two guarantees. `start()` runs only after every component in the application has been constructed, not just the ones this component depends on. That removes a whole class of bugs. And `stop()` runs for every component before any destructor. So no component starts doing work while something in the application is half set up, and no component releases a resource while anything in the application is still active.

Why not do this in constructors and destructors? keel runs them in dependency order, and in reverse, but that order only relates a component to what it depends on. It has no way to say "the exporter must not send before everything in the application is ready", or "the worker pool must stop running jobs before anything a job touches goes away". Those are statements about activity, and they span the whole application, not just one object and its dependencies.

Here's `telemetryd`'s worker pool, now with its threads in the right hooks. A component opts into `start()` and `stop()` with one line, its `lifecycle`:

```cpp
class WorkerPool {
public:
    using dependencies = keel::uses<Config, Logger>;
    using lifecycle = keel::stages<keel::start_stop>;  // keel calls start() and stop()

    explicit WorkerPool(dependencies d)
        // keel: the Logger and Config components are guaranteed to be constructed
        : logger_(d.get<Logger>()), num_workers_(d.get<Config>().workers()) {}
    void start() {
        // keel: every component in the application is guaranteed to be constructed
        for (int i = 0; i < num_workers_; ++i) threads_.emplace_back([this] { work(); });
        logger_.info("worker pool started, " + std::to_string(num_workers_) + " threads");
    }
    void stop() noexcept {
        // keel: the Logger and Config components are guaranteed **to have not** been destroyed yet
        // ... set done_, wake every thread ...
        for (auto& t : threads_) t.join();
        logger_.info("worker pool stopped");  // the Logger is still up
    }
    ...
};
```

And the exporter, which now connects to its endpoint when it starts:

```cpp
void Exporter::start() {
    if (offline_) {
        logger_.error("exporter cannot connect to " + endpoint_);
        throw std::runtime_error("cannot connect to " + endpoint_);
    }
    logger_.info("connected to " + endpoint_);
}
void Exporter::stop() noexcept { logger_.info("disconnected from " + endpoint_); }
```

The rules are the same ones as for constructors and destructors. `start()` runs in dependency order, `stop()` in reverse. Constructors and `start()` may throw. If one does, keel rolls back: it stops what has started, in reverse, destroys everything that was constructed, in reverse, and rethrows your exception unchanged. One rule covers both phases: **a failed startup leaves nothing running and nothing held.**

Run `telemetryd` with the endpoint unreachable, and the exporter's `start()` throws:

```
[info] logger up, config telemetryd.conf
[info] opened imu0
[info] opened gps0
[info] opened baro0
[info] aggregating 3 devices
[info] worker pool started, 2 threads
[error] exporter cannot connect to collector.local:9000
[info] worker pool stopped
[info] closed imu0
[info] closed gps0
[info] closed baro0
[info] logger down
```

The worker pool had already started, so it is stopped. The devices were opened, so they are closed. The logger goes last, and logs everybody's goodbyes. The exporter itself gets no `stop()`, because it never started; if `start()` throws, the component undoes its own partial work before throwing. Nobody wrote rollback code for this application. It falls out of the order.

`main()` didn't change from the first post:

```cpp
using Telemetryd = keel::app<
    keel::composition<keel::external<CliArgs>, Exporter, Aggregator, WorkerPool, DeviceManager, Logger, Config>>;

int main(int argc, char** argv) {
    CliArgs args(argc, argv);
    return keel::run<Telemetryd>(&Exporter::run, args);
}
```

`keel::run` constructs the application, then runs `start()`, `Exporter::run()` and `stop()`, then destroys the application, in that order, and shuts down even if `Exporter::run()` throws.

Most components don't need `start()` and `stop()`. A config, a logger, a cache: a constructor and maybe a destructor are enough. The hooks are there for the ones that own activity, and only those declare the `lifecycle`. Sometimes, entire applications do not need it and the stage can be dropped completely: `keel::app<Parts, keel::stages<>>`.

Here is the whole sequence, for any application. It's not keel's code exactly, but it's what keel does.

```cpp
App app{args...};
    //< constructs every component, in dependency order
    //< if a constructor throws, the ones already built are destroyed, in reverse

std::size_t started = 0;
std::exception_ptr error;
int result;
try {
    for (auto& c : app.components) { c.start(); ++started; }
    result = fn();  // Exporter::run(): runs until shutdown
} catch (...) {
    error = std::current_exception();
}
for (auto& c : reverse(first_n(app.components, started))) c.stop();  // noexcept
if (error) std::rethrow_exception(error);
return result;  // and app destroys every component, in reverse
```

There is one way down, whatever happened on the way up. A component is stopped only if it started, and destroyed only if it was constructed. Construction needs no rollback code: if a constructor throws, keel destroys the ones already built, in reverse, like C++ does for the members of a class.

### When `start/stop` are not enough

`start/stop` is one stage, and keel doesn't know anything special about it. A stage is a type that says what to call on the way up and on the way down, and you can write your own. Say the devices must be calibrated once everything is constructed, before anything starts:

```cpp
struct calibration {
    static constexpr std::string_view name = "calibration";
    static void up(auto& c) { c.calibrate(); }
    static void down(auto&) noexcept {}  // nothing to undo
};

class DeviceManager {
public:
    using dependencies = keel::uses<Config, Logger>;
    using lifecycle = keel::stages<calibration>;
    void calibrate();  // zero the IMU, wait for a GPS fix
    // ...
};

using Telemetryd = keel::app<
    keel::composition<keel::external<CliArgs>, Exporter, Aggregator, WorkerPool, DeviceManager, Logger, Config>,
    keel::stages<calibration, keel::start_stop>>;
```

The app lists its stages in order. Every rule above holds for each of them: dependency order on the way up, reverse on the way down, and rollback if one throws. A robot arm that homes its axes before its control loop starts, or an ultrasound probe that calibrates before imaging, is the same few lines.


## The Order Is a Graph, Not a List

So where does the order come from? From the declarations you already wrote. You can write it by hand correctly, but you simply do not need to.

Every component lists its dependencies in its class.

```cpp
class Config { public: using dependencies = keel::uses<CliArgs>; /* ... */ };
class Logger { public: using dependencies = keel::uses<Config>; /* ... */ };
class WorkerPool { public: using dependencies = keel::uses<Config, Logger>; /* ... */ };
class Aggregator { public: using dependencies = keel::uses<DeviceManager, WorkerPool, Logger>; /* ... */ };
```

Each entry is an edge: `WorkerPool` needs `Config` and `Logger` before it. Together, these declarations *are* the dependency graph. Nobody has to draw it or maintain it separately.

An order in which every component comes after its dependencies is a topological order of that graph, and computing one is a textbook algorithm. The one keel uses is Kahn's, from 1962: repeatedly pick a component whose dependencies have all been placed, place it, and repeat. If at some point nothing can be placed but components are left, they're waiting on each other, and that's a cycle.

The composition root lists the components in any order:

```cpp
using Telemetryd = keel::app<keel::composition<ReadyNotifier, Exporter, Metrics, Aggregator, WorkerPool,
                                               DeviceManager, Logger, Config, keel::external<CliArgs>>>;
```

(Two of these are new; I'll get to `Metrics` and `ReadyNotifier` below) The order keel derives is available as a `constexpr` array, `Telemetryd::init_order()`. Printing it:

```
CliArgs
Config
Logger
Metrics
WorkerPool
DeviceManager
Aggregator
Exporter
ReadyNotifier
```

And here's the graph, drawn by `to_dot()` from the same declarations, with that order on the nodes:

![telemetryd's dependency graph, with the derived init order numbered on each node: 1 CliArgs, 2 Config, 3 Logger, 4 Metrics, 5 WorkerPool, 6 DeviceManager, 7 Aggregator, 8 Exporter, 9 ReadyNotifier](/images/posts/keel_2/telemetryd2-graph.svg)

### Ties keep the list order

A graph usually has more than one valid topological order. `Metrics` and `WorkerPool` both depend only on things below them, and not on each other; either could go first. Which one does?

keel always places the earliest ready component in the composition list. `Metrics` is listed before `WorkerPool`, so it goes first. Swap them in the list and they swap in the order. Nothing else moves.

That sounds like a detail, but it matters in practice. It means the order is **deterministic**: same declarations, same list, same order, on every machine and every compiler. Boots are reproducible, so two logs from two runs can be diffed line by line. And when something does depend on the order of independent components, at least it fails the same way every time.

But don't rely on it. If two components need an order, that's an edge, and it belongs in a declaration. Below I show how to write one without pretending to use the other component.

## Doing It at Compile Time

keel computes the order at compile time. The components are types, the graph is a `constexpr` adjacency matrix built from their lists, and the sort is a `constexpr` function. Here's the idea, stripped down to about twenty-five lines. Each component exposes its dependencies as a `TypeList`:

```cpp
// Row of the adjacency matrix for one component: dependsOn[j] is true if it lists Cs[j].
template <class... Cs, class... Deps>
constexpr std::array<bool, sizeof...(Cs)> dependsOn(TypeList<Cs...>, TypeList<Deps...>) {
    std::array<bool, sizeof...(Cs)> row{};
    ((row[indexOf<Deps, Cs...>()] = true), ...);
    return row;
}

template <class... Cs>
constexpr std::array<std::size_t, sizeof...(Cs)> initOrder() {
    constexpr std::size_t N = sizeof...(Cs);
    // build the adjacency matrix
    const std::array<std::array<bool, N>, N> graph{dependsOn(TypeList<Cs...>{}, typename Cs::Deps{})...};
    std::array<std::size_t, N> waiting{}, order{};
    std::array<bool, N> placed{};
    // count the number of dependencies for each component
    for (std::size_t i = 0; i < N; ++i){
        for (std::size_t j = 0; j < N; ++j) {
            waiting[i] += graph[i][j];
        }
    }
    // place the components in the order
    for (std::size_t k = 0; k < N; ++k) {
        std::size_t next = 0;  // the earliest ready component keeps ties in list order
        while (next < N && (placed[next] || waiting[next] != 0)) ++next;
        if (next == N) throw "dependency cycle";  // not a constant expression: compile error
        placed[next] = true;
        order[k] = next;
        for (std::size_t i = 0; i < N; ++i) waiting[i] -= graph[i][next];
    }
    return order;
}

constexpr auto order = initOrder<Exporter, WorkerPool, Logger, Config, CliArgs>();
static_assert(order == std::array<std::size_t, 5>{4, 3, 2, 1, 0});  // CliArgs first
```

That's dense, but ordinary C++20. No template recursion, no type-level tricks beyond one fold expression: a loop, inside a function the compiler runs. Once the order is a `constexpr` array, building the application in that order is a matter of an index sequence.

It's O(N²), which may sound bad. But components are coarse, a few tens per application, and the cost is in compile time, not runtime. keel's test with 150 components (a lot), each with up to five dependencies, compiles in about a second on my personal laptop. I'll take that for an order that can't be wrong.

### Cycles, named

The sketch detects a cycle by giving up: when nothing can be placed, it reaches a `throw`, which can't run at compile time, so compilation fails. Here's what that looks like:

```
topo_sort_sketch.cpp:71:16: error: constexpr variable 'cycle' must be initialized by a constant expression
   71 | constexpr auto cycle = initOrder<P, Q>();
      |                ^       ~~~~~~~~~~~~~~~~~
topo_sort_sketch.cpp:43:24: note: subexpression not valid in a constant expression
   43 |         if (next == N) throw "dependency cycle";  // not a constant expression: compile error
```

It's correct, but not completely useful. It tells you there's a cycle somewhere. In a composition of forty components, "somewhere" is not an answer. We can improve this.

Here is what I did with keel. Let's make the error a real one. `Config` would like to log that it loaded the file, so someone adds `Logger` to its list. But `Logger` reads its level from `Config`:

```cpp
    using dependencies = keel::uses<CliArgs, Logger>;  // Config now logs, but Logger reads Config
```

```
keel.hpp:1388:19: error: static assertion failed due to requirement
'fixed<keel::detail::DependencyCycle<keel::detail::TypeList<Logger, Config>>>':
keel: dependency cycle among the components in DependencyCycle<TypeList<...>>
```

`DependencyCycle<TypeList<Logger, Config>>`. The two components on the cycle, and nothing else. Notice what's *not* in that list: every other component in `telemetryd` depends on `Logger` or `Config`, so none of them can be placed either. A naive report would name eight of the nine. keel names only the components that are actually on a cycle, which is the part you have to change.

Finding them is a second algorithm, Kosaraju's, which finds the [strongly connected components](https://en.wikipedia.org/wiki/Kosaraju%27s_algorithm) of the graph: groups of nodes that can all reach each other. A group of two or more is a cycle. It also runs at compile time, but only when the sort fails. A valid application never pays for it.

The fix is a design decision. Here, `Config` can return the message and let the caller log it, or the logger can start with a default level and pick up the configured one later. Usually one direction of a cycle is a call that should be a callback, two components that should be one, or a component that should be two (break `A` into `A + C`; `A <-> B` becomes `A -> C`, `B -> C`, and maybe `A -> B`; acyclical).

I took extra care with the error messages. The first version of these checks reported a missing dependency in about 1,500 characters. It was correct but too noisy.

I put effort so every mistake keel can detect is a class template named after the mistake, with the types involved as its arguments: `MissingDependency<Aggregator, WorkerPool>`, `DependencyCycle<TypeList<Logger, Config>>`, `AmbiguousDependency<Service, Storage, ...>`. Checks that pass instantiate nothing, so a failure type exists only when it's the mistake, and its name is in the first line of the error, where the compiler prints the failed `static_assert`. The message after it says what the mistake means. And each mistake produces exactly one error.

That matters because, if the compiler is going to check your architecture, its error messages are the user interface of the architecture. They had better be good.

The same goes for coding agents, for what it's worth. An agent that gets `MissingDependency<Aggregator, WorkerPool>` fixes the composition. An agent that gets three screens of templates could get distracted by the noise.

### The honest limits

Complete types are needed for composition. A component's header can list forward-declared types. But the composition root needs every component fully defined, because that's where keel reads the lists. That's what you want anyway: the composition root is the one place that knows everything.

Errors still come with instantiation notes. The first line names the mistake; the notes after it still walk through keel's internals. There are a few corners where a message is less direct than I'd like.

Compile-time cost is real but small. O(N²) in the number of components. Fine for tens or a hundred. MSVC's default `constexpr` step limit is about ten times lower than Clang's, so a composition of around a hundred components or more needs a flag there.

## Not Every Edge Is a Use: `optional<T>` and `after<T>`

So far, every edge meant "I use this, so it comes first". Real applications have some other kinds of edges, and conflating them is how hand-written orders get their worst comments (`"// must be after X, don't ask"`).

### `optional<T>`: use it if it's there

`telemetryd` now has a `Metrics` component that counts things. The exporter would like to count exports, but it can live without metrics: a debug build, a test, a stripped-down deployment might not compose `Metrics` at all.

```cpp
class Exporter {
public:
    using dependencies = keel::uses<keel::optional<Metrics>, Aggregator, Config, CliArgs, Logger>;
    // ...
    explicit Exporter(dependencies d)
        : metrics_(d.find<Metrics>()) /* , ... */ {}  // nullptr if Metrics isn't composed
    int run() {
        // ... in the loop:
        if (metrics_ != nullptr) metrics_->count("exports");
    }
};
```

`d.find<T>()` returns a pointer, `nullptr` if `Metrics` isn't composed. If it is, it comes before the exporter, like any dependency. Remove `Metrics` from the composition root, and the application still compiles and runs.

The access matches the promise. On an `optional<T>`, `d.get<T>()` (which returns a reference) doesn't compile, and the error tells you what to use instead:

```bash
keel.hpp:594:31: error: static assertion failed due to requirement 'detail::alwaysFalse<Metrics>':
keel: T is declared keel::optional<T>; use find<T>(), which may return nullptr
telemetryd2.cpp:258:23: note: in instantiation of function template specialization
'keel::uses<keel::optional<Metrics>, Aggregator, Config, CliArgs, Logger>::get<Metrics>' requested here
```

### `after<T>`: order without access

The second kind of edge is the one hand-written lists are full of: "this must come after that", where *this* never calls *that*.

`telemetryd` runs under a supervisor (systemd, say), which wants to know when the service is actually ready, so that it can start the things that depend on it. "Ready" means the exporter is connected. A `ReadyNotifier` component sends that signal in its `start()`. It must start after the exporter has started. But it never calls the exporter; it has nothing to ask it.

You could list `Exporter` as a dependency and never use it. That's a lie in the declaration: a reader could think it's a use, and it ties the notifier to the exporter's API for no reason. keel has a separate declaration for it:

```cpp
class ReadyNotifier {
public:
    // using dependencies = none;
    using ordering = keel::after<Exporter>;
    using lifecycle = keel::stages<keel::start_stop>;
    void start() {
        sd_notify("READY=1");  // notify systemd
    }
    void stop() noexcept {}
};
```

`after<Exporter>` is an edge for ordering only: the notifier is constructed and started after the exporter, and stopped and destroyed before it.

Without that edge, `ReadyNotifier` could start and tell the supervisor "READY" before the exporter is ready to receive connections. The supervisor would then start everything that depends on `telemetryd` against a service that may still fail to come up.

There's no access: the `ordering` puts nothing in `d`. Try it in a notifier that also uses the logger:

```cpp
    explicit ReadyNotifier(dependencies d) : logger_(d.get<Logger>()) {
        d.get<Exporter>();
        // ...
```

```bash
keel.hpp:600:31: error: static assertion failed due to requirement 'detail::alwaysFalse<Exporter>':
keel: get<T>() requires T in this class's keel::uses<...>
telemetryd2.cpp:300:11: note: in instantiation of function template specialization
'keel::uses<Logger>::get<Exporter>' requested here
```

And if `Exporter` isn't composed at all, `after<Exporter>` does nothing. There's nothing to come after.

The name is not an accident. I chose to follow the same split systemd makes between `Requires=` and `After=`. In the [systemd.unit](https://www.freedesktop.org/software/systemd/man/latest/systemd.unit.html) manual: "Note that requirement dependencies do not influence the order in which services are started or stopped." A unit can require another without an order, or be ordered after another without requiring it. systemd has been managing the lifecycle of whole services for a long time, and it found it needed both words. So do components.

I have not had a use case in which the three mechanisms in this post are not enough. Maybe it makes sense to add a `keel::Requires` edge in the future where order does not matter, no access, but the dependency must be composed.

### Three words, three promises

I chose three separate entries instead of one with flags because each one is a different promise, made to a different reader.

| You write | It promises | Access | Checked |
|---|---|---|---|
| `uses<T>` | "I use `T`; I can't work without it." | `d.get<T>()`, a reference | `T` must be composed |
| `uses<optional<T>>` | "I use `T` if it's there." | `d.find<T>()`, a pointer | `d.get<T>()` doesn't compile |
| `after<T>` | "I come after `T`, but don't touch it." | none | any access doesn't compile |

All three order the same way: if `T` is there, it comes first. What differs is what the component may do with it, and the compiler holds each component to what it declared. A reviewer reading `keel::uses<Logger>` and `keel::after<Exporter>` knows, without opening the `.cpp`, that the component logs and that its timing depends on the exporter, and nothing else.

## What the Compiler Still Can't Check

Start with the components that have no edge between them. Their relative order is the list order, which is deterministic, but it isn't something you declared, and a reviewer can't see that the code relies on it. If the order matters, write the edge; that's what `after<T>` is for. Which brings up the one edge the compiler can't catch you leaving out. A missing use doesn't compile, because you call `d.get` on it. A missing `after<T>` compiles fine, because there is nothing to call.

Of course, then there's what happens inside the hooks. keel guarantees that `Config` is constructed before `Logger`'s constructor runs. It can't check that the logger actually reads its level from it, or that a component that throws cleans up its partial work first. Threads are the sharpest case of this. The graph orders the hooks, not the threads you start in them. If the worker pool's `stop()` returns without joining, its threads keep running into the destructors of everything below. keel calls `stop()` at the right time. Making `stop()` actually stop is still your job.

Finally, everything here assumes the set of components is known at compile time. Real applications often pick an implementation at runtime, from configuration. keel provides tooling for that, which we will see in a later post, but runtime choices cannot be checked by the compiler.

## Key Takeaways

The order an application starts and stops in is not something to maintain. It's a property of the dependency graph, and a hand-written order is a copy of that graph. Worse, it's four copies: construction, init, start and shutdown, kept in different places, and nothing checks that they agree. Copies drift, and the shutdown copy drifts quietly.

Once every component declares what it needs as types, the graph is in the code, and the order is a sort the compiler can compute. A cycle stops being a hang or a crash at startup and becomes a compile error that names only the components on it. Splitting each component's life into resources (constructor and destructor) and activity (`start()`/`stop()`) means nothing runs while something is half set up, nothing is released while something still runs, and a failed startup rolls back to nothing. And because not every edge is a use, keel has three words for three promises: a dependency, an `optional<T>`, and an `after<T>`.

So far every component in `telemetryd` has been a concrete class, and every one of them always runs. Real applications depend on interfaces, swap implementations for tests, and let configuration decide what runs. We will see how to do that later in this series.

The complete example for this post is on [Compiler Explorer](https://godbolt.org/z/54EWGW4b7). Run it with `--offline` to see a rollback, or with `-DMISTAKE=1` in the compiler flags to see the cycle. Then move things around in the composition list and watch the order not change.

Write the edges down. Let the compiler do the sorting.

> Next: {% post_link keel_3 %}
