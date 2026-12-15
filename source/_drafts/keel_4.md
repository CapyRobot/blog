---
title: Structuring a C++ Application - Configuration is a runtime decision. Composition isn't.
id: configuration-is-a-runtime-decision
date: 2026-12-13
tags:
 - C++
enable_comments: true
description: "Interfaces, build variants, choices made at boot, and testing by composing less: where variation belongs, and how keel keeps every variant checked at compile time."
---

1. {% post_link keel_1 %}
2. {% post_link keel_2 %}
3. {% post_link keel_3 %}
4. ► {% post_title %}
5. {% post_link keel_5 %}
6. `... WIP ...`

---
<!--
DRAFT 1 (2026-11-11). Open items for the author:

- [ ] Title. Using "Configuration is a runtime decision. Composition isn't." Outline
      alternatives: "Interfaces, variants, and testing"; "Choosing implementations without
      losing the compiler".
- [ ] Compiler Explorer: two TODO blocks below ("Testing by Composing Less" and the closing).
      Paste each into godbolt.org with a fixed Clang version and -std=c++20, add the short
      links, and delete the blocks. Execution arguments for the closing one: --export file --rounds 2.
- [ ] The listings are trimmed from examples/*.cpp, which compile against keel 0.3 (keel/include,
      d6ad83e) with Apple clang 17 (-std=c++20 -Wall -Wextra, no warnings).
      Compiler errors and run output regenerated from those files on 2026-12-12, paths trimmed;
      keel.hpp line numbers are from the single header (keel/keel.hpp) and will change with the
      release. Not checked with GCC or MSVC.
- [ ] keel::boot<> and keel::choice<> come with keel 0.3, which isn't released yet: publish after
      the 0.3 release. examples/telemetryd_choice.cpp is the runnable example; examples/use-cases.cpp has
      compositions from other fields, checked by keel at compile time (declarations only).
- [ ] "Why the Design Looks Like This" shows class heads from keel's design before 0.1.0
      (enabled() on every component; Alternative<I> in the dependency list). They are marked
      as the earlier design in the text and do NOT compile. They're
      illustrative, not in examples/.
- [ ] This is now post 4 (after the order-is-a-graph post and the service-locator post, both
      published). The order-is-a-graph post introduces optional<T> and after<T>, but doesn't say
      how the declarations got where they are; the design section here tells that story.
- [ ] Diagrams: telemetryd-factory.svg and telemetryd-choice.svg (both 2026-12-12) come from
      app.to_dot() (examples built with -DPRINT_DOT, run with --export file; log lines removed);
      where-variation-lives.dot is hand-written. Regenerate with
      `dot -Tsvg X.dot -o X.svg`.
- [ ] "How it works, if you build your own" (2026-12-14): the sketch is
      examples/choice_check_sketch.cpp (static_asserts for the three telemetryd cases).
- [ ] Length: ~4.0k words of prose without code blocks and output after the 2026-12-10
      style pass (was ~4.2k). Still long for the published style; see the split proposal below.
-->

Every application has an `if (config.useX)` somewhere. The question is where. The easy answer is an `if` wherever the question comes up. It works just fine until the `if`s are too many and nobody knows which combination ships.

This post is about the other answer: put variation in the composition root and in a small number of declared places, and keep the compiler's promise everywhere else. It starts with interfaces, so a component can depend on what something does instead of which class does it. Then build variants, the cheapest answer when the choice is known before you build. Then choices only configuration can make: first with what the earlier posts already give you, a component that picks its backend in its constructor, which is usually enough, and then, when it isn't, a small boot stage that reads the configuration before the rest is built. Finally, we see that testing within this design is easy; a test is just a smaller composition.

In case you skipped the previous posts, I built [keel](https://github.com/mcreduardo/keel), a library for application composition with type-checked dependencies. `telemetryd` became a set of components that declare their dependencies in the class and take them in their constructor, and a composition root that lists them. If it compiles, every component gets what it asked for, and the startup and shutdown order follow from the graph.

That promise held so far because every component was exactly one class, always there. Real applications don't stay that simple. Online devices export over HTTPS, offline devices write to a file. The bench build talks to simulated hardware. A test wants the aggregator without the devices. Each of those is a question of *variation*: who provides this, in which build, under which configuration?

> Between the last and this post, keel 0.3 is released, and the examples in the entire series are updated to use it. The syntax changes, but the semantics stay the same. Some of the changes are:
> - Components now take their dependencies in their constructor, rather than through a `getComponent<T>()` helper.
> - The `init()` and `deinit()` stages are gone, and related work must happen in the constructor and destructor.
> - keel traits like `uses<>` and `after<>` are now type aliases, not base classes.

## Interfaces Without Glue: `implements<I>`

So far, every dependency named a concrete class. `Aggregator` needs a `DeviceManager`, and there is exactly one. That stops working the moment there are two ways to do the same job. Online devices post the summary to a collector over HTTPS; offline devices append it to a local file. The export loop shouldn't know *how* a summary leaves the process. So the first post's `Exporter` keeps its loop, and the sending moves behind an interface, `Sink`:

```cpp
// The interface: plain C++, not a component.
struct Sink {
    virtual ~Sink() = default;
    virtual void send(double mean) = 0;
};

// The export loop depends on the interface, never on an implementation.
class Exporter {
public:
    using dependencies = keel::uses<Aggregator, Sink, CliArgs>;
    explicit Exporter(dependencies d)
        : aggregator_(d.get<Aggregator>()),
          sink_(d.get<Sink>()),  // whichever component provides it
          rounds_(d.get<CliArgs>().rounds()) {}

    int run() {
        for (int i = 0; i < rounds_; ++i) sink_.send(aggregator_.collect());
        return 0;
    }

private:
    Aggregator& aggregator_;
    Sink& sink_;
    int rounds_;
};
```

An implementation is a component that says it provides the interface:

```cpp
class HttpSink : public Sink {
public:
    using dependencies = keel::uses<Config, Logger, TlsContext>;
    using provides = keel::implements<Sink>;
    explicit HttpSink(dependencies d)
        : endpoint_(d.get<Config>().endpoint()), logger_(d.get<Logger>()), tls_(d.get<TlsContext>()) {}

    void send(double mean) override {
        logger_.info("POST https://" + endpoint_ + "/summary (" + tls_.certificate() + "): mean=" + std::to_string(mean));
    }

private:
    std::string endpoint_;
    const Logger& logger_;
    const TlsContext& tls_;
};
```

Read the top of the class. `dependencies` says what `HttpSink` *needs*: `Config`, `Logger` and `TlsContext`. `provides` and the base class say what it *is*: a provider of `Sink`, and a `Sink`. **`dependencies` says what a component needs; `provides` says what it is.**

### Exactly one, or the build fails

A declared dependency on `Sink` means "*the* sink". If nothing provides it, that's the same `MissingDependency` you saw in the first post. If two components do, keel won't pick one for you. Compose `HttpSink` and a `FileSink` together, and Clang says:

```
keel.hpp:1219:19: error: static assertion failed due to requirement
'fixed<keel::detail::AmbiguousDependency<Exporter, Sink, keel::detail::TypeList<HttpSink, FileSink>>>':
keel: ambiguous dependency: the Component in AmbiguousDependency<Component, Interface, TypeList<Providers...>>
needs one Interface (...), and each of the Providers is or provides it. Compose only one of them, depend on
the one you want by its own type, depend on keel::all<Interface> to use all of them (...), or let
configuration choose: make them options of one keel::choice<...>, so that exactly one is built.
```

The error names the component that needs one, the interface, and both candidates. And it lists the ways out, which, as it happens, is the outline of this post.

### Why `implements<I>` *and* the interface?

```cpp
class HttpSink : public Sink {
public:
    using provides = keel::implements<Sink>; // isn't this redundant?
```

Deriving from `Sink` could be enough, keel would look for any composed class that derives from `Sink` and use it. I decided against it for two reasons.

First, a dependency resolves to the exact type, or to a component that *declares* it provides that type. Nothing else. A class that happens to derive from `Sink` (a test helper, an adapter, a subclass someone added for a different reason) would otherwise become the sink silently. We avoid a class of mistakes on the cost of one extra line.

Secondly, deriving from an interface and providing it are different things, and sometimes you want only the first. Say the HTTP sink should retry on failure. The retry logic doesn't belong in HttpSink, so it goes in a decorator that wraps it:

```cpp
class HttpSink : public Sink { /* no implements<Sink>: it's wrapped, not provided */ };

class RetryingSink : public Sink {
public:
    using dependencies = keel::uses<HttpSink>;  // the concrete type it wraps
    using provides = keel::implements<Sink>;    // what Exporter gets
    explicit RetryingSink(dependencies d) : inner_(d.get<HttpSink>()) {}
    void send(double mean) override { /* retry around inner_.send(mean) */ }
private:
    HttpSink& inner_;
};
```

Both classes are a Sink, and both are composed. If deriving were enough, keel would have two candidates and no way to tell which one Exporter should get. With implements<>, the answer is one line in the class that provides it: Exporter gets the retrying sink, and the HTTP sink is just a part of it.

### All of them: `all<I>`

Sometimes "the one" is wrong, and you want every provider: all the health checks, all the routes, all the plugins. That's `keel::all<I>`. As we saw right above, `uses<I>` would stop the build if there more than one; ambiguity is not allowed.

```cpp
class HealthReport {
public:
    using dependencies = keel::uses<keel::all<HealthCheck>, Logger>;
    explicit HealthReport(dependencies d) {
        int ok = 0;
        const std::span<HealthCheck* const> checks = d.all<HealthCheck>();
        for (const HealthCheck* check : checks) ok += check->healthy() ? 1 : 0;
        d.get<Logger>().info("health: " + std::to_string(ok) + "/" + std::to_string(checks.size()) + " ok");
    }
};
```

In `telemetryd`, `DeviceManager` and `WorkerPool` each derive from `HealthCheck` and declare `using provides = keel::implements<HealthCheck>;`. `HealthReport` gets both, in construction order, and is constructed after both. `all<I>` means "at least one": a health report with nothing to check is a composition mistake, so zero providers is a compile error. When none is genuinely fine (optional plugins), the dependency is `optional<all<I>>`.

## Build Variants: Choose in the Composition Root

Before reaching for configuration, ask the cheapest question first: do you know the answer at build time?

Often you do. Online and offline devices are different products, flashed with different images. The simulator is a different binary. Then the answer is not an `if` at all. It's two compositions:

```cpp
using Core = keel::bundle<keel::external<CliArgs>, Config, Logger, DeviceManager, WorkerPool, Aggregator, HealthReport,
                          Exporter>;

using Online = keel::app<keel::composition<Core, TlsContext, HttpSink>>;
using Offline = keel::app<keel::composition<Core, Storage, FileSink>>;
```

`keel::bundle` names a group of components (here with the command line, an external that `main()` owns), and it's expanded in place, so `Online` is just a list: the command line and nine components. Both compositions share everything except how a summary leaves the device, and each one is checked on its own: `Online` has exactly one `Sink`, and so does `Offline`. They can live in one program, with `main()` picking one before anything is constructed:

```cpp
int main(int argc, char** argv) try {
    CliArgs args(argc, argv);
    return offline(argc, argv) ? keel::run<Offline>(&Exporter::run, args) : keel::run<Online>(&Exporter::run, args);
} catch (const std::exception& e) { /* ... */ }
```

Or in two programs, one `main()` each. Either way, the offline image contains no TLS code it could accidentally initialize, and nobody wrote an `if` inside a component.

Everything is checked, and what isn't composed isn't in the binary. Use it whenever the choice is known before you compose.

### Guards for the variants you don't build

There's a catch with templated compositions. Templates are checked when they're instantiated, so a composition that no binary of *your* build uses is never checked. The bench variant rots quietly while everyone works on the device build, and the next person who needs it gets a page of errors. So put guards next to the compositions:

```cpp
static_assert(keel::require_valid<keel::composition<Core, TlsContext, HttpSink>>);
static_assert(keel::require_valid<keel::composition<Core, Storage, FileSink>>);
```


## Choices That Only Configuration Can Make

Sometimes the answer isn't known when you build. The same image ships to every device, and a line in the config file decides how the summary leaves the process: `http` posts it to the collector, `file` appends it to a local file, `off` drops it. Or a field engineer switches a device to offline mode because its uplink is broken. These are decided after `main()` starts, by reading a file. `http` needs a `TlsContext`, which loads a client certificate; offline devices don't have one provisioned. `file` needs `Storage`, the local data directory, which every device has.

### A backend inside a component

You don't need anything new for this. `Exporter` stays the one component that exports, and it creates the configured `Sink` in its constructor, as a plain C++ object rather than a component:

```cpp
// Implementations of the Sink interface, as plain C++ classes, not components.
class HttpBackend : public Sink { /* POST to the collector, using TlsContext */ };
class FileBackend : public Sink { /* append to a file in Storage */ };
class NullBackend : public Sink { void send(double) override {} };  // export is off

class Exporter {
public:
    using dependencies = keel::uses<Aggregator, Config, CliArgs, Logger, TlsContext, Storage>;
    explicit Exporter(dependencies d) : aggregator_(d.get<Aggregator>()), rounds_(d.get<CliArgs>().rounds()) {
        const Config& config = d.get<Config>();
        const std::string& mode = config.exportMode();
        if (mode == "http") {
            sink_ = std::make_unique<HttpBackend>(config.endpoint(), d.get<TlsContext>(), d.get<Logger>());
        } else if (mode == "file") {
            sink_ = std::make_unique<FileBackend>(d.get<Storage>());
        } else if (mode == "off") {
            sink_ = std::make_unique<NullBackend>();
        } else {
            throw std::runtime_error("unknown export mode '" + mode + "' in " + config.path());
        }
    }

    int run() {
        for (int i = 0; i < rounds_; ++i) sink_->send(aggregator_.collect());
        return 0;
    }

private:
    Aggregator& aggregator_;
    int rounds_;
    std::unique_ptr<Sink> sink_;
};
```

The component hides a factory, and it gets a lot right. Nobody else changes: `main()`, the composition root and every other component are the same as before. The graph stays fully static, and the compiler's promise holds without exceptions. It's plain C++; anyone who reads the class understands it. And a bad config value is an ordinary error, in your code, with your message, and the usual rollback:

```
$ ./telemetryd --export ftp
[info] logger up, config telemetryd.conf
[info] tls: loaded client.pem for collector.local:9000
[info] storage at /var/lib/telemetryd
...
[info] logger down
telemetryd: unknown export mode 'ftp' in telemetryd.conf
```

Use this when the backends share their dependencies, or when the union is cheap and can't fail. In my experience, that's most of the time: a cache that is Redis or in-memory, a compressor that is zstd or none, a clock that is real or replayed. One component, an `if` in its constructor, done.

### Where it stops being enough

Look at that log again. The mode was wrong, and TLS still came up first. That's the first limit: the component's dependency list is the union of every backend's. `Exporter` lists `TlsContext` and `Storage` because one backend needs each, so both are composed and constructed on every device. Run it with `--export file`, and the same `tls: loaded client.pem` line shows up. On a real offline device without a certificate, that's a `TlsContext` constructor that throws, and a device that won't boot.

There's no fix from inside the component. Its dependency list is part of a type, fixed at compile time, and `TlsContext` is in it. Declaring it `keel::optional<TlsContext>` only helps if something can leave `TlsContext` out, and with what the earlier posts give you, nothing can. The configuration is read in `Exporter`'s constructor, after everything it lists is already built.

The second limit: the backends aren't components. `HttpBackend` has no `start()` or `stop()` that keel calls; `Exporter` forwards them by hand if they matter. It isn't in `init_order()`, in the startup timings, or in the graph, where `Exporter` is one box with edges to everything any backend might use:

![telemetryd with a backend chosen inside Exporter: Exporter is one node with edges to TlsContext and Storage](/images/posts/keel_4/telemetryd-factory.svg)
<!-- diagram source: telemetryd-factory.dot, from app.to_dot() (examples/telemetryd_factory.cpp, -DPRINT_DOT, --export file). Render: dot -Tsvg telemetryd-factory.dot -o telemetryd-factory.svg -->

The third: a test can pick a backend through the configuration, but it can't hand `Exporter` a fake `Sink`. `Exporter` builds its own.

Each limit has the same cause. The variation lives inside a component, where the graph can't see it. The interface is already there: `HttpSink` and `FileSink`, the components from the interfaces section, do the same jobs as the backends. What's missing is a way for configuration to choose between components.

### Keeping the check

And here's the tension. A keel composition is a type. It's fixed at compile time, and that's exactly why the compiler can check it. The config file is read at runtime, in `Config`'s constructor. Configuration can't add a component to a type. So how do you let configuration choose without giving up the check?

Look at the build variants again. `main()` picks `Online` or `Offline` before anything is constructed, and each one is fully checked. That's exactly what we want, except that `main()` has to know the answer, and the answer is in a file that `Config` reads, after `CliArgs` says where the file is and whether `--export` overrides it. To make the choice in `main()`, you'd build `Config` by hand, before keel, and lose the rollback and the graph for the first part of your application.

So keel does it in two steps. First it brings up what the decision needs, then it decides, then it builds the rest.

## Boot First: `keel::boot<>`

The composition root says which components come up before any decision:

```cpp
using Telemetryd = keel::app<keel::composition<keel::external<CliArgs>, keel::boot<Config>, Exporter, ExportBackend,
                                               Storage, Aggregator, WorkerPool, DeviceManager, Logger>>;
```

keel constructs the components in `keel::boot<...>`, in dependency order, as usual (`CliArgs` is an external: `main()` owns it, so it's there from the start). Then it makes the decisions. Then it constructs everything else. The stages and the destruction cover both parts as one application, and a failure anywhere rolls back whatever is up, boot components included.

The split is written down, in the one place that lists the application. Nothing is inferred. The compiler checks the boundary: a boot component can't depend on anything outside `boot<>` but externals, and everything in `boot<>` must be something a decision reads, directly or through its dependencies. Boot is for the decision, not for whatever you'd like to come up early. Without a choice, there's nothing to boot for, and `boot<>` is an error.

## Choosing a Component: `keel::choice<>`

A choice is a small type that lists the options and decides between them:

```cpp
using Http = keel::bundle<HttpSink, TlsContext>;

struct ExportBackend : keel::choice<Http, FileSink, NullSink> {
    static selection choose(const Config& config) {
        const std::string& mode = config.exportMode();  // --export overrides the file
        if (mode == "http") return select<Http>();
        if (mode == "file") return select<FileSink>();
        if (mode == "off") return select<NullSink>();
        throw std::runtime_error("unknown export mode '" + mode + "' in " + config.path());
    }
};
```

`HttpSink`, `FileSink` and `NullSink` are the ordinary providers of `Sink` from the build variants. Nothing about them changes, and `Exporter` still lists plain `Sink`. It never learns there was a choice.

`choose` is a plain static function. Its parameters say what the decision reads, so `Config` must be a boot component (or an external), and the compiler checks that. If the decision needs more, add a parameter. It returns exactly one option: `select<T>` compiles only for a `T` in the list, so "none" or "two" can't happen. A value that matches nothing is your exception, with your message, thrown before anything outside `boot<>` is constructed. Only the boot components roll back, and here they don't even log:

```
$ ./telemetryd --export ftp
telemetryd: unknown export mode 'ftp' in telemetryd.conf
```

The rule for what exists is one sentence: in the main list, a component is always there; inside an option, it's there exactly when that option is picked. With `--export file`, `FileSink` is constructed, and `HttpSink` and `TlsContext` aren't. They're in the binary, but they never exist as objects, and no certificate is loaded:

```
$ ./telemetryd --export file --rounds 2
[info] logger up, config telemetryd.conf
[info] storage at /var/lib/telemetryd
[info] worker pool up, 2 threads
[info] opened imu0
[info] opened gps0
[info] opened baro0
[info] aggregating 3 devices
[info] append to /var/lib/telemetryd/summary.log: mean=21.000000
[info] append to /var/lib/telemetryd/summary.log: mean=21.000000
[info] closed imu0
[info] closed gps0
[info] closed baro0
[info] worker pool down
[info] logger down
```

The graph shows all of it. `CliArgs` is marked external and `Config` boot, every option says which choice it belongs to, and once the app is constructed, what wasn't picked is gray:

![telemetryd with a choice: CliArgs is external and Config is boot; HttpSink, TlsContext and NullSink are options of ExportBackend that weren't picked](/images/posts/keel_4/telemetryd-choice.svg)
<!-- diagram source: telemetryd-choice.dot, from app.to_dot() once constructed (examples/telemetryd_choice.cpp, -DPRINT_DOT, --export file; log lines removed). Render: dot -Tsvg telemetryd-choice.dot -o telemetryd-choice.svg -->

### Options that bring their own dependencies

That's what `Http` is for. `TlsContext` is only needed to export over HTTP, so it belongs to that option, not to the application. `keel::bundle` is the same one the build variants use, and `Http` reads like the difference between `Online` and `Offline`. That's on purpose: a choice at boot and a choice at build time are the same idea, made at different times.

Something every option needs, like `Storage` if `FileSink` and a future `MqttSink` both wrote to disk, stays in the main list. Something two options need goes in both. It's built once if either is picked.

What can't happen is a component in the main list *requiring* something that lives only in an option, because it might not be there. Make `Exporter` require `TlsContext`, and Clang says:

```
keel.hpp:1238:19: error: static assertion failed due to requirement
'fixed<keel::detail::NotInEveryRun<Exporter, TlsContext, ExportBackend>>': keel: the Component in
NotInEveryRun<Component, T, Choice> requires T (...), and T, or every provider of it, is in options of Choice
that may not be picked when Component is there. Use keel::optional<T> (...) and handle nullptr (none),
put T or a provider of it in every option of Choice, or list it in the main list. ...
```

A main-list component that can work without it says so with `keel::optional<TlsContext>`, and gets `nullptr` from `d.find<TlsContext>()` when HTTP isn't picked.

### Turning something off

"Don't run this at all on some devices" is a choice with an empty option:

```cpp
struct Shell : keel::choice<DebugShell, keel::none> {
    static selection choose(const Config& config) { return config.debugShell() ? select<DebugShell>() : select<keel::none>(); }
};
```

That works when nothing requires `DebugShell`. When something requires it, an empty option is a compile error, and there are two ways out. If doing nothing is a correct implementation, make it one. `Exporter` requires a `Sink`, and with export off, dropping each summary is exactly right, so `NullSink` is an option like the others:

```cpp
// The null object: export is off, and Exporter doesn't need to know.
class NullSink : public Sink {
public:
    using provides = keel::implements<Sink>;
    void send(double) override {}  // drop it
};
```

That's the [null object pattern](https://en.wikipedia.org/wiki/Null_object_pattern). Don't use it when doing nothing would be wrong. A null `Storage` that pretends to save files hides a real failure; there, the dependents should declare `optional<>` and decide what to do.

And remember that a component that isn't picked is still compiled in. If a feature must not ship on some products at all (a debug shell on a production image, say), that's not a configuration decision. It's a build variant.

### Backend inside a component, or a choice?

| | Backend inside a component | `keel::choice<>` |
|---|---|---|
| Dependencies | The union of every backend's, always built. | Each option's own, built only when picked. |
| Lifecycle | The component forwards it by hand. | Each option is a component. |
| `init_order()`, timings, `to_dot()` | One box. | One box per component that exists. |
| Tests | Pick a backend; the component stays real. | Compose the option you want, or a fake. |
| Bad configuration | Your error, in the component's constructor. | Your error, in `choose`, before the rest is built. |
| Needs from keel | Nothing. | `boot<>` and `choice<>`. |

I start with the backend inside a component. I switch to a choice when the backends need different dependencies, especially ones that can't come up everywhere, or when each one deserves its own lifecycle.

### How it works, if you build your own

The runtime side is the order loop from the previous post with one condition added. Construct the boot components, in that same order. Call each choice's `choose`. Then construct the rest, skipping every component that lives in an option that wasn't picked. Destroy whatever was built, in reverse. It's bookkeeping, not much else.

The check is the interesting part. A required dependency must be built whatever the choices pick. That sounds like checking every combination of picks, and with several choices, the number of combinations is the product of their options: ten choices of three options each is 59'049 different applications. Checking each one is exponential, but you don't have to. Two rules make the choices independent: every choice is made at every boot, and it picks exactly one option. `choose` is code that runs at boot, so the compiler has to assume any combination of picks can happen. Then the question splits per choice.

A required `T` is built whatever the choices pick if
1. a provider is in the main list,
2. or in the same option as the component that requires it,
3. or if one choice has a provider in *every* one of its options.

Otherwise some combination of picks leaves it out.

```cpp
// Where a component lives: the main list (always built), or one option of one choice.
struct Location {
    bool inMainList;
    std::size_t choice;  // when not in the main list
    std::size_t option;
};

struct ComponentInfo {
    bool providesT;     // is a provider of T?
    Location location;  // where the component lives
};

// Is a provider of T built whatever the choices pick?
template <std::size_t NumberOfComponents, std::size_t NumberOfChoices>
constexpr bool alwaysProvided(const std::array<ComponentInfo, NumberOfComponents>& componentInfo, // includes the dependent
                              const std::array<std::size_t, NumberOfChoices>& optionsPerChoice,
                              std::size_t dependentIndex)
{
    // helper: is a provider of T in the given choice and option?
    auto optionProvidesT = [&](std::size_t choice, std::size_t option) {
        for (std::size_t c = 0; c < NumberOfComponents; ++c) {
            const Location& at = componentInfo[c].location;
            // component provides T, and is in the given choice and option
            if (componentInfo[c].providesT && !at.inMainList && at.choice == choice && at.option == option)
                return true;
        }
        return false;
    };

    // check if the dependency is always built
    for (std::size_t c = 0; c < NumberOfComponents; ++c) {
        if (componentInfo[c].providesT && componentInfo[c].location.inMainList) return true;
    }

    // check if dependency and dependent are built together in an option
    const Location& self = componentInfo[dependentIndex].location;
    if (!self.inMainList && optionProvidesT(self.choice, self.option)) return true;

    // check if the dependency is built in every option of a choice
    for (std::size_t choice = 0; choice < NumberOfChoices; ++choice) {
        bool everyOptionProvidesT = true;
        for (std::size_t option = 0; option < optionsPerChoice[choice]; ++option) {
            everyOptionProvidesT = everyOptionProvidesT && optionProvidesT(choice, option);
        }
        if (everyOptionProvidesT)
            return true;
    }

    return false;
}
```

`componentInfo` comes from the composition, one array per dependency type `T`, the same way the adjacency matrix did in the previous post. The cost is one pass over the components per option, for each dependency: it grows with the *sum* of the options, not their product. For ten choices of three, that's 30 passes, not 59'049 applications. For `telemetryd`, `Exporter`'s `Sink` passes, because every option of `ExportBackend` provides one. A new main list component depending on `TlsContext` fails, because only the HTTP option has it, and that's the `NotInEveryRun` error. `HttpSink`'s `TlsContext` passes, because the two are in the same option.

The real check does a little more with the same idea. "At most one provider" counts instead of asking yes or no: the providers in the main list, plus, for each choice, the most that any single option brings. And the error names the choice that can leave `T` out. It's still linear in the number of options.

## Why the Design Looks Like This

I took me a while to arrive at the design of `boot<>` and `choice<>`. It's keel's third try. If you're curious, here's the story, how I initially implemented it, and why the current design is better.

### The first version: `enabled()` on every component

In the first version, every component had a `virtual bool enabled() const`, returning `true` by default. Override it, and configuration could switch the component off. A disabled component was constructed, but none of its hooks ran. Several providers of one interface were allowed if they were marked as alternatives, and the enabled one won:

```cpp
// keel's first design, before the 0.1.0 release. Not valid keel today.
class TlsContext : public keel::Component<Config, Logger> {
    bool enabled() const override { return getComponent<Config>().exportMode() == "http"; }
};

class FileSink : public keel::Component<Config, Storage, keel::Alternative<Sink>>, public Sink {
    bool enabled() const override { return getComponent<Config>().exportMode() == "file"; }
};
```

That convenience was the problem. If *any* component could switch itself off, then *any* required dependency could be missing at runtime. `Aggregator` lists `WorkerPool`, the composition compiles, and at startup keel says the worker pool is disabled. Reading `keel::Component<WorkerPool>`, you couldn't tell whether `WorkerPool` might be off; you had to open it and look for an override. Every application paid for it, including the ones that never switched anything off.

Two smaller problems made it worse. Picture a `Logger` with an accessor of its own, `bool enabled() const`, meaning "is logging on?". It overrides keel's hook, silently, because the names and signatures match. Set the level to `off`, and every component that requires the `Logger` fails to start. The opposite mistake was just as quiet: write `bool enabled()` without `const`, and it doesn't override anything.

### The second version: opt-in `Conditional`

So switching off became opt-in. keel 0.2.0 had `keel::Conditional`, a base class with one pure virtual function, `bool enabled() const`, and `keel::Alternative<I>`, a base class next to `Provides<I>`. Only components that derive from `Conditional` are asked, the compiler forces the right signature, and nothing may require a conditional component. That closed the hole.

It still composed everything. Every alternative was constructed, and so were its dependencies, so a disabled `HttpSink` didn't stop `TlsContext` from loading a certificate. To keep TLS off, `TlsContext` had to be conditional itself, on the same setting (coupling in the component implementation level). Then `HttpSink` couldn't require it, because nothing may require a conditional component, so it took `Optional<TlsContext>` and checked it in its own `enabled()`. Two functions had to agree about one setting, and every alternative needed two marker bases. It was correct, and it was hard to explain.

**Validation of optional components was fully done in runtime. And not by keel, but by the application code.**

### The third version: decide before building

I was not happy with the design, but I had not put much effort into fixing it since it worked. Composition issues at runtime are loud and clear, and the silent ones are silent and likely not noticed.

Then keel 0.3 came and removed the `init()` phase, pushing initialization to construction time. That forced me to rethink the design. `enabled()` was asked after construction, so keel had to construct everything that might be asked. Making the decision first, with only the boot components up, removes the reason to build the rest. Options become plain components, the decision is one function you can read, and "turned off" means "never constructed".

Two things I considered and left out. keel could work out the boot components from `choose`'s parameters, but then some components would be constructed before the decision and others after, and nothing in the composition root would say which; I'd rather you write `boot<>`. And keel could drop components that only an unpicked option needs, even when they're listed in the main list. That's convenient, but it means something you listed can be missing, and you'd have to know the rule to see why. So listing a component means it's there.

### The principle, framework or not

Here's the part I'd keep even without keel: **let configuration fail only at declared points.** A required dependency is a promise. Configuration shouldn't be able to break it from somewhere you can't see. A backend inside a component follows the same principle: its one point of failure is the `else` branch in its constructor, and you wrote it. `choose` is the same idea, moved to where the composition is.

## Testing by Composing Less

The first post said that testing `Aggregator` means composing a smaller application: "`Aggregator`, plus fake devices and a small worker pool". Here is how to get there. `Aggregator` lists the concrete `DeviceManager`, and keel matches exact types, so the first step is to give the fake a place to go.

Michael Feathers calls that place a *seam*: "a place where you can alter behavior in your program without editing in that place" (quoted in Martin Fowler's [Legacy Seam](https://martinfowler.com/bliki/LegacySeam.html)). C++ has more than one kind, the linker and the preprocessor among them. In a keel application, the natural ones are the interfaces components depend on, and creating one where you want a fake makes testing much easier. So the test starts with a small change to production code:

```cpp
struct Devices {
    virtual ~Devices() = default;
    virtual std::size_t count() const = 0;
    virtual double read(std::size_t device) = 0;
};

class DeviceManager : public Devices {
public:
    using dependencies = keel::uses<Config, Logger>;
    using provides = keel::implements<Devices>;
    /* ... */
};

class Aggregator {
public:
    using dependencies = keel::uses<Devices, WorkerPool, Logger>;  // was DeviceManager
    /* ... */
};
```

Now the fake is a component that provides the same interface:

```cpp
class FakeDevices : public Devices {
public:
    using provides = keel::implements<Devices>;
    std::size_t count() const override { return values.size(); }
    double read(std::size_t device) override { return values[device]; }

    std::vector<double> values = {1.0, 2.0, 6.0};
};
```

No mocking framework, no expectations to program. It's a small, working implementation, what Martin Fowler calls a *fake* in [Mocks Aren't Stubs](https://martinfowler.com/articles/mocksArentStubs.html), and it's plain C++.

### The compiler writes the to-do list

Start with the smallest test you can imagine:

```cpp
keel::app<keel::composition<Aggregator, FakeDevices>> app;
```

```
keel.hpp:1212:19: error: static assertion failed due to requirement
'fixed<keel::detail::MissingDependency<Aggregator, WorkerPool>>': keel: missing dependency: ...
keel.hpp:1212:19: error: static assertion failed due to requirement
'fixed<keel::detail::MissingDependency<Aggregator, Logger>>': keel: missing dependency: ...
```

That's the test's to-do list, written by the compiler. Add `WorkerPool` and `Logger`, and the next build asks for `Config` (both need it); add that, and it asks for `CliArgs`, which the test passes in the way `main()` does, as a `keel::external`. Three rounds, and you know exactly what this component drags in. If the list surprises you, that's a finding too: maybe `Aggregator` shouldn't need all of that.

The test, with the infrastructure in a bundle so the next test can reuse it:

```cpp
using Infrastructure = keel::bundle<WorkerPool, Logger, Config, keel::external<CliArgs>>;

void aggregatorAveragesTheDevices() {
    CliArgs args;
    keel::app<keel::composition<Aggregator, FakeDevices, Infrastructure>> app(args);  // constructs them all
    expect(app.get<Aggregator>().collect() == 3.0, "Aggregator averages the devices");
}
```

`WorkerPool` is the real one, with real threads. It's cheap, and a fake would test less. Fakes are useful for what's slow, flaky or physical (devices, network, clocks). Also for injecting errors and logic hard to achieve with a real implementation.

The same trick works one level up. `Exporter` needs a `Sink`, so the test gives it one that records what it was sent. And since a component takes its dependencies in its constructor, the component under test doesn't even need to be composed: the test constructs it, with the fake and the aggregator from the smaller app:

```cpp
class RecordingSink : public Sink {
public:
    using provides = keel::implements<Sink>;
    void send(double mean) override { sent.push_back(mean); }

    std::vector<double> sent;
};

void exporterSendsOneSummaryPerRound() {
    CliArgs args;  // 3 rounds
    keel::app<keel::composition<Aggregator, FakeDevices, Infrastructure>> app(args);
    RecordingSink sink;
    Exporter exporter({app.get<Aggregator>(), sink, args});  // no app needed for the one under test
    exporter.run();
    expect(sink.sent == std::vector<double>{3.0, 3.0, 3.0}, "Exporter sends one summary per round");
}
```

Each test composition is checked like the production one. When `Aggregator` gains a dependency next month, these tests stop compiling and name it; when `Exporter` does, its constructor call stops compiling. A mock-based test would compile fine and fail somewhere stranger. I've come to see heavy mocking as a sign that the composition can't be cut; when it can, you compose less instead.

You can find the examples above in [Compiler Explorer](https://godbolt.org/z/5sYEEMMK6) and try them yourself.



### Where this stops

Components are coarse, and so are these tests. They check that the parts fit and that a component does its job with its neighbors. The logic *inside* a component (the averaging, a retry policy, a parser) is plain C++ in plain classes, and it gets ordinary unit tests, without keel. If you find yourself composing an application to test a function, the function wants to move out of the component.

## Key Takeaways

Depend on interfaces, and bind them in the composition root. A component declares what it needs, and apart from that, what it provides. Two providers of the same interface are a build error for ambiguity, not a coin toss.

Where variation lives: build time (which composition), boot (which option is picked), inside a component (plain C++):

![](/images/posts/keel_4/where-variation-lives.svg)
<!-- diagram source: where-variation-lives.dot (hand-written). Render: dot -Tsvg where-variation-lives.dot -o where-variation-lives.svg -->

Prefer build-time variants. Separate compositions cost nothing at runtime, are fully checked, and leave out what isn't composed; guard every one of them with `require_valid`. For choices only configuration can make, start with the backend inside a component, and use a `keel::choice<>` when the backends need different dependencies or their own lifecycle: bring up only what the decision reads, decide, then build the rest. Either way, let configuration fail only at declared points.

And test by composing less. Put interfaces at the seams you want to fake, compose the component with fakes, and let the compiler tell you what's missing.

The complete `telemetryd` with a choice is on [Compiler Explorer](https://godbolt.org/z/Gbz6Eerq3). Run it with `--export file`, then `--export ftp`, and make `Exporter` require `TlsContext` to see keel refuse it.

Decide at compile time what you can. Declare where you can't.

> Next (WIP): what the linker does to your components.
