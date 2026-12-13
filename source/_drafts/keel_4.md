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
- [ ] The running example renames the first post's `Exporter` (the export loop) to `Publisher`, and
      `Exporter` becomes the interface. Said once in the interfaces section. OK, or rename the interface
      (`Sink`, `Uplink`) and keep the first post's names?
- [ ] This is now post 4 (after the order-is-a-graph post and the service-locator post, both
      published). The order-is-a-graph post introduces optional<T> and after<T>, but doesn't say
      how the declarations got where they are; the design section here tells that story.
- [ ] "Testing by Composing Less" admits that the first post's "fake devices" sentence was ahead
      of the code (Aggregator lists the concrete DeviceManager). The first post is published:
      keep the admission, or edit it in place (e.g. "fake devices, once DeviceManager is behind
      an interface")?
- [ ] Diagrams: telemetryd-factory.svg and telemetryd-choice.svg (both 2026-12-12) come from
      app.to_dot() (examples built with -DPRINT_DOT, run with --export file; log lines removed);
      where-variation-lives.dot is hand-written. Regenerate with
      `dot -Tsvg X.dot -o X.svg`.
- [ ] Length: ~4.0k words of prose without code blocks and output after the 2026-12-10
      style pass (was ~4.2k). Still long for the published style; see the split proposal below.
-->

@ai-comment Split proposal, like post 2 was split: (0) "Configurability With What You Already Have" alone → "Configurability with what you already have", ending on its three limits (short, like the service-locator post); (a) "Interfaces Without Glue" + "Build Variants" → "Interfaces and build variants"; (b) "Choices That Only Configuration Can Make" through "Why the Design Looks Like This" → "Configuration is a runtime decision. Composition isn't." (could split again with "Why the Design Looks Like This" on its own, as "Let configuration fail only at declared points"); (c) "Testing by Composing Less" → "Testing by composing less", with the first Compiler Explorer block.



Every application has an `if (config.useX)` somewhere. The question is where. The easy answer is an `if` wherever the question comes up. I've done it, many times, and it works until the `if`s are everywhere and nobody knows which combination ships.

This post is about the other answer: put variation in the composition root and in a small number of declared places, and keep the compiler's promise everywhere else. It starts with what the earlier posts already give you, a component that picks its backend in its constructor, which is usually enough. Then it moves the variation where the compiler can see it: interfaces, build variants, and, for choices only configuration can make, a small boot stage that reads the configuration before the rest is built. And a test is just a smaller composition.

In case you skipped the previous posts, I built [keel](https://github.com/mcreduardo/keel), a library for application composition with type-checked dependencies. `telemetryd` became a set of components that declare their dependencies in the class and, since keel 0.3, take them in their constructor (`explicit C(dependencies d)`), and a composition root that lists them. If it compiles, every component gets what it asked for, and the startup and shutdown order follow from the graph.

That promise held so far because every component was exactly one class, always there. Real applications don't stay that simple. Online devices export over HTTPS, offline devices write to a file. The bench build talks to simulated hardware. A test wants the aggregator without the devices. Each of those is a question of *variation*: who provides this, in which build, under which configuration?

## Configurability With What You Already Have

Start with the most common case. The same image ships to every device, and a line in the config file decides how the summary leaves the process: `http` posts it to the collector, `file` appends it to a local file, `off` drops it. `http` needs a `TlsContext`, which loads a client certificate; offline devices don't have one provisioned. `file` needs `Storage`, the local data directory, which every device has.

You don't need anything new for this. The components from the earlier posts are enough: `Exporter` stays the one component that exports, and the choice becomes a plain C++ backend behind it, created in its constructor:

```cpp
struct ExportBackend {  // plain C++, not a component
    virtual ~ExportBackend() = default;
    virtual void send(double mean) = 0;
};
class HttpBackend : public ExportBackend { /* POST to the collector, using TlsContext */ };
class FileBackend : public ExportBackend { /* append to a file in Storage */ };
class NullBackend : public ExportBackend { void send(double) override {} };  // export is off

class Exporter {
public:
    using dependencies = keel::uses<Aggregator, Config, CliArgs, Logger, TlsContext, Storage>;
    explicit Exporter(dependencies d) : aggregator_(d.get<Aggregator>()), rounds_(d.get<CliArgs>().rounds()) {
        const Config& config = d.get<Config>();
        const std::string& mode = config.exportMode();
        if (mode == "http") {
            backend_ = std::make_unique<HttpBackend>(config.endpoint(), d.get<TlsContext>(), d.get<Logger>());
        } else if (mode == "file") {
            backend_ = std::make_unique<FileBackend>(d.get<Storage>());
        } else if (mode == "off") {
            backend_ = std::make_unique<NullBackend>();
        } else {
            throw std::runtime_error("unknown export mode '" + mode + "' in " + config.path());
        }
    }

    int run() {
        for (int i = 0; i < rounds_; ++i) backend_->send(aggregator_.collect());
        return 0;
    }

private:
    Aggregator& aggregator_;
    int rounds_;
    std::unique_ptr<ExportBackend> backend_;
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

The third: a test can pick a backend, but it can't replace `Exporter` itself. Everything that uses `Exporter` gets the real one, with its real dependencies.

Each limit has the same cause. The variation lives inside a component, where the graph can't see it. The rest of this post moves it out, one step at a time: first interfaces, so a component can depend on *what* something does instead of *which class* does it, then choices made by configuration between components.

## Interfaces Without Glue: `implements<I>`

So far, every dependency named a concrete class. `Aggregator` needs a `DeviceManager`, and there is exactly one. That stops working the moment there are two ways to do the same job as components, the way the backends above want to be. So the export loop shouldn't know *how* a summary leaves the process. The first post's `Exporter` keeps its loop and is renamed `Publisher`; the sending moves behind an interface, the backend interface from above, and it takes the name `Exporter`:

@ai-comment The rename keeps the outline's names (Exporter interface, HttpExporter/FileExporter). If renaming post 1's component feels like a trick, the alternative is to keep `Exporter` and call the interface `Sink`; all examples would change.

```cpp
// The interface: plain C++, not a component.
struct Exporter {
    virtual ~Exporter() = default;
    virtual void send(double mean) = 0;
};

// The export loop depends on the interface, never on an implementation.
class Publisher {
public:
    using dependencies = keel::uses<Aggregator, Exporter, CliArgs>;
    explicit Publisher(dependencies d)
        : aggregator_(d.get<Aggregator>()),
          exporter_(d.get<Exporter>()),  // whichever component provides it
          rounds_(d.get<CliArgs>().rounds()) {}

    int run() {
        for (int i = 0; i < rounds_; ++i) exporter_.send(aggregator_.collect());
        return 0;
    }

private:
    Aggregator& aggregator_;
    Exporter& exporter_;
    int rounds_;
};
```

An implementation is a component that says it provides the interface:

```cpp
class HttpExporter : public Exporter {
public:
    using dependencies = keel::uses<Config, Logger, TlsContext>;
    using provides = keel::implements<Exporter>;
    explicit HttpExporter(dependencies d)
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

Read the top of the class. `dependencies` says what `HttpExporter` *needs*: `Config`, `Logger` and `TlsContext`. `provides` and the base class say what it *is*: a provider of `Exporter`, and an `Exporter`. **`dependencies` says what a component needs; `provides` says what it is.** I'll come back to how keel arrived at that further down.

### Exactly one, or the build fails

A dependency on `Exporter` means "*the* exporter". If nothing provides it, that's the same `MissingDependency` you saw in the first post. If two components do, keel won't pick one for you. Compose `HttpExporter` and a `FileExporter` together, and Clang says:

```
keel.hpp:1219:19: error: static assertion failed due to requirement
'fixed<keel::detail::AmbiguousDependency<Publisher, Exporter, keel::detail::TypeList<HttpExporter, FileExporter>>>':
keel: ambiguous dependency: the Component in AmbiguousDependency<Component, Interface, TypeList<Providers...>>
needs one Interface (...), and each of the Providers is or provides it. Compose only one of them, depend on
the one you want by its own type, depend on keel::all<Interface> to use all of them (...), or let
configuration choose: make them options of one keel::choice<...>, so that exactly one is built.
```

The error names the component that needs one, the interface, and both candidates. And it lists the ways out, which, as it happens, is the outline of this post.

### Why `implements<I>` *and* the interface?

Deriving from `Exporter` should be enough, shouldn't it? keel could look for any composed class that derives from `Exporter` and use it.

I decided against it. A dependency resolves to the exact type, or to a component that *declares* it provides that type. Nothing else. A class that happens to derive from `Exporter` (a test helper, an adapter, a subclass someone added for a different reason) would otherwise become the exporter silently. Since that's almost always a forgotten declaration, keel reports it instead. Drop `using provides = keel::implements<Exporter>;` from `FileExporter` and the build stops:

```
keel.hpp:1303:19: error: static assertion failed due to requirement
'fixed<keel::detail::UndeclaredProvider<Publisher, Exporter, FileExporter>>': keel: the Component in
UndeclaredProvider<Component, T, Derived> depends on T (...), and Derived derives from T without providing
it: keel matches exact types, so Derived isn't used as a T. Declare it in Derived, `using provides =
keel::implements<T>;`; or depend on Derived.
```

(Both outputs are shortened.) The cost is one extra line. In exchange, "who provides the exporter?" has an answer you can grep for.

### All of them: `all<I>`

Sometimes "exactly one" is wrong, and you want every provider: all the health checks, all the routes, all the plugins. That's `keel::all<I>`:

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

In `telemetryd`, `DeviceManager` and `WorkerPool` each derive from `HealthCheck` and declare `using provides = keel::implements<HealthCheck>;`. `HealthReport` gets both, in construction order, and is constructed after both. `all<I>` means "at least one": a health report with nothing to check is a composition mistake, so zero providers is a compile error. When none is genuinely fine (optional plugins), the dependency is `keel::optional<keel::all<I>>`.

## Build Variants: Choose in the Composition Root

Before reaching for configuration, ask the cheapest question first: do you know the answer at build time?

Often you do. Online and offline devices are different products, flashed with different images. The simulator is a different binary. Then the answer is not an `if` at all. It's two compositions:

```cpp
using Core = keel::bundle<keel::external<CliArgs>, Config, Logger, DeviceManager, WorkerPool, Aggregator, HealthReport,
                          Publisher>;

using Online = keel::app<keel::composition<Core, TlsContext, HttpExporter>>;
using Offline = keel::app<keel::composition<Core, Storage, FileExporter>>;
```

`keel::bundle` names a group of components (here with the command line, an external that `main()` owns), and it's expanded in place, so `Online` is just a list: the command line and nine components. Both compositions share everything except how a summary leaves the device, and each one is checked on its own: `Online` has exactly one `Exporter`, and so does `Offline`. They can live in one program, with `main()` picking one before anything is constructed:

```cpp
int main(int argc, char** argv) try {
    CliArgs args(argc, argv);
    return offline(argc, argv) ? keel::run<Offline>(&Publisher::run, args) : keel::run<Online>(&Publisher::run, args);
} catch (const std::exception& e) { /* ... */ }
```

Or in two programs, one `main()` each. Either way, the offline image contains no TLS code it could accidentally initialize, and nobody wrote an `if` inside a component.

### Guards for the variants you don't build

There's a catch with several compositions. Templates are checked when they're instantiated, so a composition that no binary of *your* build uses is never checked. The bench variant rots quietly while everyone works on the device build, and the next person who needs it gets a page of errors. So put guards next to the compositions:

```cpp
static_assert(keel::require_valid<keel::composition<Core, TlsContext, HttpExporter>>);
static_assert(keel::require_valid<keel::composition<Core, Storage, FileExporter>>);
static_assert(!keel::is_valid<keel::composition<Core, TlsContext, HttpExporter, Storage, FileExporter>>);  // two Exporters
```

`require_valid` is `true`, or the same compile error that composing the list would give. `is_valid` is a plain `bool`, for compositions that must *not* compile. Neither constructs anything.

**This is the strongest tool in the post, and it costs nothing at runtime.** Everything is checked, and what isn't composed isn't in the binary. Use it whenever the choice is known before you compose.

## Choices That Only Configuration Can Make

Sometimes it isn't known. The same image ships to every device, and a line in the config file decides whether this one exports over HTTPS or to a file. Or a field engineer switches a device to offline mode because its uplink is broken. These are decided after `main()` starts, by reading a file.

And here's the tension. A keel composition is a type. It's fixed at compile time, and that's exactly why the compiler can check it. The config file is read at runtime, in `Config`'s constructor. Configuration can't add a component to a type. So how do you let configuration choose without giving up the check?

@ai-comment `keel::Boot<>` and `keel::Choice<>` are on keel's main branch (commits 3dd66e9, a1dd3f9, 8d3badc, 2026-12-10), not in a release yet: publish after a keel release that has them, and link that version. Listings and output below come from examples/telemetryd_choice.cpp against that keel.

Look at the build variants again. `main()` picks `Online` or `Offline` before anything is constructed, and each one is fully checked. That's exactly what we want, except that `main()` has to know the answer, and the answer is in a file that `Config` reads, after `CliArgs` says where the file is and whether `--export` overrides it. To make the choice in `main()`, you'd build `Config` by hand, before keel, and lose the rollback and the graph for the first part of your application.

So keel does it in two steps. First it brings up what the decision needs, then it decides, then it builds the rest.

## Boot First: `keel::boot<>`

The composition root says which components come up before any decision:

```cpp
using Telemetryd = keel::app<keel::composition<keel::external<CliArgs>, keel::boot<Config>, Publisher, ExportBackend,
                                               Storage, Aggregator, WorkerPool, DeviceManager, Logger>>;
```

keel constructs the components in `keel::boot<...>`, in dependency order, as usual (`CliArgs` is an external: `main()` owns it, so it's there from the start). Then it makes the decisions. Then it constructs everything else. The stages and the destruction cover both parts as one application, and a failure anywhere rolls back whatever is up, boot components included.

The split is written down, in the one place that lists the application. Nothing is inferred. The compiler checks the boundary: a boot component can't depend on anything outside `boot<>` but externals, and everything in `boot<>` must be something a decision reads, directly or through its dependencies. Boot is for the decision, not for whatever you'd like to come up early. Without a choice, there's nothing to boot for, and `boot<>` is an error.

## Choosing a Component: `keel::choice<>`

A choice is a small type that lists the options and decides between them:

```cpp
using Http = keel::bundle<HttpExporter, TlsContext>;

struct ExportBackend : keel::choice<Http, FileExporter, NullExporter> {
    static selection choose(const Config& config) {
        const std::string& mode = config.exportMode();  // --export overrides the file
        if (mode == "http") return select<Http>();
        if (mode == "file") return select<FileExporter>();
        if (mode == "off") return select<NullExporter>();
        throw std::runtime_error("unknown export mode '" + mode + "' in " + config.path());
    }
};
```

`HttpExporter`, `FileExporter` and `NullExporter` are the ordinary providers of `Exporter` from the build variants. Nothing about them changes, and `Publisher` still lists plain `Exporter`. It never learns there was a choice.

`choose` is a plain static function. Its parameters say what the decision reads, so `Config` must be a boot component (or an external), and the compiler checks that. If the decision needs more, add a parameter. It returns exactly one option: `select<T>` compiles only for a `T` in the list, so "none" or "two" can't happen. A value that matches nothing is your exception, with your message, thrown before anything outside `boot<>` is constructed. Only the boot components roll back, and here they don't even log:

```
$ ./telemetryd --export ftp
telemetryd: unknown export mode 'ftp' in telemetryd.conf
```

The rule for what exists is one sentence: in the main list, a component is always there; inside an option, it's there exactly when that option is picked. With `--export file`, `FileExporter` is constructed, and `HttpExporter` and `TlsContext` aren't. They're in the binary, but they never exist as objects, and no certificate is loaded:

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

![telemetryd with a choice: CliArgs is external and Config is boot; HttpExporter, TlsContext and NullExporter are options of ExportBackend that weren't picked](/images/posts/keel_4/telemetryd-choice.svg)
<!-- diagram source: telemetryd-choice.dot, from app.to_dot() once constructed (examples/telemetryd_choice.cpp, -DPRINT_DOT, --export file; log lines removed). Render: dot -Tsvg telemetryd-choice.dot -o telemetryd-choice.svg -->

### Options that bring their own dependencies

That's what `Http` is for. `TlsContext` is only needed to export over HTTP, so it belongs to that option, not to the application. `keel::bundle` is the same one the build variants use, and `Http` reads like the difference between `Online` and `Offline`. That's on purpose: a choice at boot and a choice at build time are the same idea, made at different times.

Something every option needs, like `Storage` if `FileExporter` and a future `MqttExporter` both wrote to disk, stays in the main list. Something two options need goes in both. It's built once if either is picked.

What can't happen is a component in the main list *requiring* something that lives only in an option, because it might not be there. Make `Publisher` require `TlsContext`, and Clang says:

```
keel.hpp:1238:19: error: static assertion failed due to requirement
'fixed<keel::detail::NotInEveryRun<Publisher, TlsContext, ExportBackend>>': keel: the Component in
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

That works when nothing requires `DebugShell`. When something requires it, an empty option is a compile error, and there are two ways out. If doing nothing is a correct implementation, make it one. `Publisher` requires an `Exporter`, and with export off, dropping each summary is exactly right, so `NullExporter` is an option like the others:

```cpp
// The null object: export is off, and Publisher doesn't need to know.
class NullExporter : public Exporter {
public:
    using provides = keel::implements<Exporter>;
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

## Why the Design Looks Like This

This section makes `boot<>` and `choice<>` look obvious. They're keel's third try.

### The first version: `enabled()` on every component

In the first version, every component had a `virtual bool enabled() const`, returning `true` by default. Override it, and configuration could switch the component off. A disabled component was constructed, but none of its hooks ran. Several providers of one interface were allowed if they were marked as alternatives, and the enabled one won:

```cpp
// keel's first design, before the 0.1.0 release. Not valid keel today.
class TlsContext : public keel::Component<Config, Logger> {
    bool enabled() const override { return getComponent<Config>().exportMode() == "http"; }
};

class FileExporter : public keel::Component<Config, Storage, keel::Alternative<Exporter>>, public Exporter {
    bool enabled() const override { return getComponent<Config>().exportMode() == "file"; }
};
```

@ai-comment The Logger accessor collision below is presented as "picture this", not as an incident: the design log records it as found in review. Turn it into an anecdote only if it really happened to you.

That convenience was the problem. If *any* component could switch itself off, then *any* required dependency could be missing at runtime. `Aggregator` lists `WorkerPool`, the composition compiles, and at startup keel says the worker pool is disabled. Reading `keel::Component<WorkerPool>`, you couldn't tell whether `WorkerPool` might be off; you had to open it and look for an override. Every application paid for it, including the ones that never switched anything off.

Two smaller problems made it worse. Picture a `Logger` with an accessor of its own, `bool enabled() const`, meaning "is logging on?". It overrides keel's hook, silently, because the names and signatures match. Set the level to `off`, and every component that requires the `Logger` fails to start. The opposite mistake was just as quiet: write `bool enabled()` without `const`, and it doesn't override anything.

### The second version: opt-in `Conditional`

So switching off became opt-in. keel 0.2.0 had `keel::Conditional`, a base class with one pure virtual function, `bool enabled() const`, and `keel::Alternative<I>`, a base class next to `Provides<I>`. Only components that derive from `Conditional` are asked, the compiler forces the right signature, and nothing may require a conditional component. That closed the hole.

It still composed everything. Every alternative was constructed, and so were its dependencies, so a disabled `HttpExporter` didn't stop `TlsContext` from loading a certificate. To keep TLS off, `TlsContext` had to be conditional itself, on the same setting. Then `HttpExporter` couldn't require it, because nothing may require a conditional component, so it took `Optional<TlsContext>` and checked it in its own `enabled()`. Two functions had to agree about one setting, and every alternative needed two marker bases. It was correct, and it was hard to explain.

### The third version: decide before building

The root cause was timing. `enabled()` was asked after construction, so keel had to construct everything that might be asked. Making the decision first, with only the boot components up, removes the reason to build the rest. Options become plain components, the decision is one function you can read, and "turned off" means "never constructed".

Two things I considered and left out. keel could work out the boot components from `choose`'s parameters, but then some components would be constructed before the decision and others after, and nothing in the composition root would say which; I'd rather you write `boot<>`. And keel could drop components that only an unpicked option needs, even when they're listed in the main list. That's convenient, but it means something you listed can be missing, and you'd have to know the rule to see why. So listing a component means it's there.

### The principle, framework or not

Here's the part I'd keep even without keel: **let configuration fail only at declared points.** A required dependency is a promise. Configuration shouldn't be able to break it from somewhere you can't see. A backend inside a component follows the same principle: its one point of failure is the `else` branch in its constructor, and you wrote it. `choose` is the same idea, moved to where the composition is.

### A follow-up: what a component *is* stays apart from what it needs

When `Conditional` became a base class, the class heads read oddly: "is an alternative `Exporter`" was in the dependency list, and "can be turned off" in the bases. So the markers moved out of the list, and `Provides<I>` became a base class too. Then the class head read as two sentences: *needs `Config` and `Storage`*; *provides `Exporter`*.

That one had a trade-off too. C++20 can't list a class's base classes, so keel could only ask "do you provide `Exporter`?" for each interface that something referred to. A `Provides<I>` that nothing depended on wasn't checked. It was a blind spot, though nothing broke because of it.

keel 0.3 kept the two sentences and dropped the base classes. A component is a plain class: `using dependencies = keel::uses<...>` says what it needs, `using provides = keel::implements<...>` what it is, `using ordering = keel::after<...>` what it only comes after, and it takes its dependencies in its constructor, `explicit C(dependencies d)`, instead of looking them up with `getComponent<T>()` in `init()`. `provides` is a list keel can read, so the blind spot is gone: every interface a component declares is checked, whether or not anything depends on it.

## Testing by Composing Less

The first post promised that testing `Aggregator` would mean composing a smaller application: "`Aggregator`, plus fake devices and a small worker pool". I have to come clean: as written, that didn't work. `Aggregator` listed the concrete `DeviceManager`, and keel matches exact types. There was no way to put a fake in its place.

That's not a bug in the promise; it's the lesson. **A fake needs a seam.** Michael Feathers defines a seam as "a place where you can alter behavior in your program without editing in that place" (quoted in Martin Fowler's [Legacy Seam](https://martinfowler.com/bliki/LegacySeam.html)), and in a keel application, the seams are the interfaces components depend on. So the first step of the test is a small change to production code:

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

`WorkerPool` is the real one, with real threads. It's cheap, and a fake would test less. Fake what's slow, flaky or physical (devices, network, clocks), not what's merely there.

The same trick works one level up. `Publisher` needs an `Exporter`, so the test gives it one that records what it was sent. And since a component takes its dependencies in its constructor, the component under test doesn't even need to be composed: the test constructs it, with the fake and the aggregator from the smaller app:

```cpp
class RecordingExporter : public Exporter {
public:
    using provides = keel::implements<Exporter>;
    void send(double mean) override { sent.push_back(mean); }

    std::vector<double> sent;
};

void publisherSendsOneSummaryPerRound() {
    CliArgs args;  // 3 rounds
    keel::app<keel::composition<Aggregator, FakeDevices, Infrastructure>> app(args);
    RecordingExporter exporter;
    Publisher publisher({app.get<Aggregator>(), exporter, args});  // no app needed for the one under test
    publisher.run();
    expect(exporter.sent == std::vector<double>{3.0, 3.0, 3.0}, "Publisher sends one summary per round");
}
```

Each test composition is checked like the production one. When `Aggregator` gains a dependency next month, these tests stop compiling and name it; when `Publisher` does, its constructor call stops compiling. A mock-based test would compile fine and fail somewhere stranger. I've come to see heavy mocking as a sign that the composition can't be cut; when it can, you compose less instead.

<!-- TODO: copy and paste this to Compiler Explorer (godbolt.org), compiler: a fixed Clang version, flags: -std=c++20, then add the short link here -->
```cpp
// telemetryd, tested by composing less: Aggregator in a small composition with a fake, and
// Publisher constructed by the test itself with a fake exporter. Aggregator depends on the
// Devices interface instead of the concrete DeviceManager, so a test can put FakeDevices in its
// place.
//
// Build: c++ -std=c++20 -I<keel>/include telemetryd_test.cpp -o telemetryd_test
//        (Linux: add -pthread)
// Run:   ./telemetryd_test
//
// Compile errors quoted in the post:
//   -DSHOW_TODO_LIST   compose Aggregator with FakeDevices only: the compiler lists what's missing
#include <https://raw.githubusercontent.com/mcreduardo/keel/refs/tags/v0.3.0/keel.hpp>

#include <atomic>
#include <condition_variable>
#include <cstdio>
#include <cstdlib>
#include <exception>
#include <functional>
#include <future>
#include <mutex>
#include <queue>
#include <stdexcept>
#include <string>
#include <thread>
#include <vector>

// --- CliArgs, Config, Logger: as in the first post ----------------------------
struct UsageError : std::runtime_error {
    using std::runtime_error::runtime_error;
};

// The parsed command line: owned by main() and passed to the app (keel::external).
class CliArgs {
public:
    CliArgs() = default;  // tests compose without a command line
    CliArgs(int argc, char** argv) {
        for (int i = 1; i < argc; ++i) {
            const std::string flag = argv[i];
            if ((flag != "--rounds" && flag != "--export") || i + 1 == argc) throw UsageError("bad argument: " + flag);
            const std::string value = argv[++i];
            if (flag == "--export") exportMode_ = value;
            if (flag == "--rounds") rounds_ = std::atoi(value.c_str());
            if (rounds_ <= 0) throw UsageError("--rounds needs a positive number");
        }
    }
    const std::string& configPath() const { return configPath_; }
    const std::string& exportMode() const { return exportMode_; }
    int rounds() const { return rounds_; }

private:
    std::string configPath_ = "telemetryd.conf";
    std::string exportMode_;  // overrides the config file
    int rounds_ = 3;
};

class Config {
public:
    using dependencies = keel::uses<CliArgs>;
    explicit Config(dependencies d) : path_(d.get<CliArgs>().configPath()) {
        const std::string& mode = d.get<CliArgs>().exportMode();
        exportMode_ = mode.empty() ? "http" : mode;
    }

    const std::string& path() const { return path_; }
    const std::vector<std::string>& devices() const { return devices_; }
    int workers() const { return workers_; }
    const std::string& endpoint() const { return endpoint_; }
    const std::string& dataDir() const { return dataDir_; }
    const std::string& exportMode() const { return exportMode_; }  // "http", "file" or "off"

private:
    std::string path_;
    // A real agent parses the file at path_. Fixed values here.
    std::vector<std::string> devices_ = {"imu0", "gps0", "baro0"};
    int workers_ = 2;
    std::string endpoint_ = "collector.local:9000";
    std::string dataDir_ = "/var/lib/telemetryd";
    std::string exportMode_;
};

class Logger {
public:
    using dependencies = keel::uses<Config>;
    explicit Logger(dependencies d) { info("logger up, config " + d.get<Config>().path()); }
    ~Logger() { info("logger down"); }

    void info(const std::string& message) const {
        std::lock_guard lock(mutex_);
        std::printf("[info] %s\n", message.c_str());
    }

private:
    mutable std::mutex mutex_;
};

// --- Devices: the interface Aggregator needs, so that a test can fake it ---------
struct Devices {
    virtual ~Devices() = default;
    virtual std::size_t count() const = 0;
    virtual double read(std::size_t device) = 0;
};

class DeviceManager : public Devices {
public:
    using dependencies = keel::uses<Config, Logger>;
    using provides = keel::implements<Devices>;
    explicit DeviceManager(dependencies d) : logger_(d.get<Logger>()), devices_(d.get<Config>().devices()) {
        for (const auto& name : devices_) logger_.info("opened " + name);
    }
    ~DeviceManager() {
        for (const auto& name : devices_) logger_.info("closed " + name);
    }

    std::size_t count() const override { return devices_.size(); }
    double read(std::size_t device) override { return 10.0 * static_cast<double>(device + 1) + static_cast<double>(++reads_ % 3); }

private:
    const Logger& logger_;
    std::vector<std::string> devices_;
    std::atomic<int> reads_{0};
};

class WorkerPool {
public:
    using dependencies = keel::uses<Config, Logger>;
    explicit WorkerPool(dependencies d) : logger_(d.get<Logger>()) {
        const int n = d.get<Config>().workers();
        for (int i = 0; i < n; ++i) threads_.emplace_back([this] { work(); });
        logger_.info("worker pool up, " + std::to_string(n) + " threads");
    }
    ~WorkerPool() {
        {
            std::lock_guard lock(mutex_);
            done_ = true;
        }
        wake_.notify_all();
        for (auto& t : threads_) t.join();
        logger_.info("worker pool down");
    }

    std::future<double> submit(std::function<double()> task) {
        std::packaged_task<double()> job(std::move(task));
        auto result = job.get_future();
        {
            std::lock_guard lock(mutex_);
            queue_.push(std::move(job));
        }
        wake_.notify_one();
        return result;
    }

private:
    void work() {
        for (;;) {
            std::packaged_task<double()> job;
            {
                std::unique_lock lock(mutex_);
                wake_.wait(lock, [this] { return done_ || !queue_.empty(); });
                if (done_ && queue_.empty()) return;
                job = std::move(queue_.front());
                queue_.pop();
            }
            job();
        }
    }

    const Logger& logger_;
    std::vector<std::thread> threads_;
    std::queue<std::packaged_task<double()>> queue_;
    std::mutex mutex_;
    std::condition_variable wake_;
    bool done_ = false;
};

class Aggregator {
public:
    using dependencies = keel::uses<Devices, WorkerPool, Logger>;  // was DeviceManager
    explicit Aggregator(dependencies d) : devices_(d.get<Devices>()), pool_(d.get<WorkerPool>()) {
        d.get<Logger>().info("aggregating " + std::to_string(devices_.count()) + " devices");
    }

    double collect() {
        std::vector<std::future<double>> reads;
        for (std::size_t d = 0; d < devices_.count(); ++d) {
            reads.push_back(pool_.submit([this, d] { return devices_.read(d); }));
        }
        double sum = 0;
        for (auto& r : reads) sum += r.get();
        return sum / static_cast<double>(reads.size());
    }

private:
    Devices& devices_;
    WorkerPool& pool_;
};

// --- The interface, and the export loop that uses it ---------------------------
struct Exporter {
    virtual ~Exporter() = default;
    virtual void send(double mean) = 0;
};

class Publisher {
public:
    using dependencies = keel::uses<Aggregator, Exporter, CliArgs>;
    explicit Publisher(dependencies d)
        : aggregator_(d.get<Aggregator>()), exporter_(d.get<Exporter>()), rounds_(d.get<CliArgs>().rounds()) {}

    int run() {
        for (int i = 0; i < rounds_; ++i) exporter_.send(aggregator_.collect());
        return 0;
    }

private:
    Aggregator& aggregator_;
    Exporter& exporter_;
    int rounds_;
};


// --- Fakes: plain classes that provide the same interfaces ----------------------
class FakeDevices : public Devices {
public:
    using provides = keel::implements<Devices>;
    std::size_t count() const override { return values.size(); }
    double read(std::size_t device) override { return values[device]; }

    std::vector<double> values = {1.0, 2.0, 6.0};
};

class RecordingExporter : public Exporter {
public:
    using provides = keel::implements<Exporter>;
    void send(double mean) override { sent.push_back(mean); }

    std::vector<double> sent;
};

// --- Tests (plain functions; use your test framework of choice) -----------------
int failures = 0;

void expect(bool ok, const char* what) {
    std::printf("%s: %s\n", ok ? "PASS" : "FAIL", what);
    if (!ok) ++failures;
}

using Infrastructure = keel::bundle<WorkerPool, Logger, Config, keel::external<CliArgs>>;

void aggregatorAveragesTheDevices() {
    CliArgs args;
#ifndef SHOW_TODO_LIST
    keel::app<keel::composition<Aggregator, FakeDevices, Infrastructure>> app(args);  // constructs them all
#else
    keel::app<keel::composition<Aggregator, FakeDevices>> app;
#endif
    expect(app.get<Aggregator>().collect() == 3.0, "Aggregator averages the devices");
}

void publisherSendsOneSummaryPerRound() {
    CliArgs args;  // 3 rounds
    keel::app<keel::composition<Aggregator, FakeDevices, Infrastructure>> app(args);
    RecordingExporter exporter;
    Publisher publisher({app.get<Aggregator>(), exporter, args});  // no app needed for the one under test
    publisher.run();
    expect(exporter.sent == std::vector<double>{3.0, 3.0, 3.0}, "Publisher sends one summary per round");
}

int main() {
    aggregatorAveragesTheDevices();
    publisherSendsOneSummaryPerRound();
    return failures == 0 ? 0 : 1;
}
```

### Guards belong in the test target too

Make sure the test target includes the header with the composition guards for your build variants. It builds on every change, it's where people look when something is red, and it then checks every product variant, including the ones nobody on the team builds locally. A guarded variant doesn't rot quietly.

### Where this stops

Components are coarse, and so are these tests. They check that the parts fit and that a component does its job with its neighbors. The logic *inside* a component (the averaging, a retry policy, a parser) is plain C++ in plain classes, and it gets ordinary unit tests, without keel. If you find yourself composing an application to test a function, the function wants to move out of the component.

![Where variation lives: build time (which composition), boot (which option is picked), inside a component (plain C++)](/images/posts/keel_4/where-variation-lives.svg)
<!-- diagram source: where-variation-lives.dot (hand-written). Render: dot -Tsvg where-variation-lives.dot -o where-variation-lives.svg -->

## Key Takeaways

Depend on interfaces, and bind them in the composition root. A component declares what it needs, and apart from that, what it provides. Two providers of the same interface are a build error, not a coin toss.

Prefer build-time variants. Separate compositions cost nothing at runtime, are fully checked, and leave out what isn't composed; guard every one of them with `require_valid`. For choices only configuration can make, start with the backend inside a component, and use a `keel::choice<>` when the backends need different dependencies or their own lifecycle: bring up only what the decision reads, decide, then build the rest. Either way, let configuration fail only at declared points.

And test by composing less. Put interfaces at the seams you want to fake, compose the component with fakes, and let the compiler tell you what's missing.

@ai-comment The outline's other candidate opener, "A mock is a confession that your composition can't be cut", is used softened in section 8 instead of the opening.

The complete `telemetryd` with a choice is on [Compiler Explorer](TODO). Run it with `--export file`, then `--export ftp`, and make `Publisher` require `TlsContext` to see keel refuse it.

<!-- TODO: copy and paste this to Compiler Explorer (godbolt.org), compiler: a fixed Clang version, flags: -std=c++20, execution arguments: --export file --rounds 2, then add the short link here. Replace #include <keel/keel.hpp> with the released keel.hpp's URL (#include <https://raw.githubusercontent.com/mcreduardo/keel/vX.Y.Z/keel.hpp>). -->
```cpp
// telemetryd, choosing the exporter by configuration with keel::boot<...> and keel::choice<...>:
// Config comes up first, ExportBackend::choose() picks one option, and only that option is
// built. TlsContext is part of the HTTP option, so it doesn't exist otherwise.
//
// Build: c++ -std=c++20 -I<keel>/include telemetryd_choice.cpp -o telemetryd_choice
//        (Linux: add -pthread)
// Run:   ./telemetryd_choice --rounds 2                  HTTP export (the config's default)
//        ./telemetryd_choice --export file --rounds 2    file export; no TLS
//        ./telemetryd_choice --export off --rounds 2     the null object: nothing is sent
//        ./telemetryd_choice --export ftp                choose() throws: only boot rolls back
//        compile with -DPRINT_DOT to print the dependency graph (once constructed) instead
//
// Compile error quoted in the post:
//   -DSHOW_NOT_IN_EVERY_RUN   Publisher requires TlsContext, which only the HTTP option has
#include <keel/keel.hpp>

#include <atomic>
#include <condition_variable>
#include <cstdio>
#include <cstdlib>
#include <exception>
#include <functional>
#include <future>
#include <mutex>
#include <queue>
#include <stdexcept>
#include <string>
#include <thread>
#include <vector>

// --- CliArgs, Config, Logger: as in the first post ----------------------------
struct UsageError : std::runtime_error {
    using std::runtime_error::runtime_error;
};

// The parsed command line: owned by main() and passed to the app (keel::external).
class CliArgs {
public:
    CliArgs(int argc, char** argv) {
        for (int i = 1; i < argc; ++i) {
            const std::string flag = argv[i];
            if ((flag != "--rounds" && flag != "--export") || i + 1 == argc) throw UsageError("bad argument: " + flag);
            const std::string value = argv[++i];
            if (flag == "--export") exportMode_ = value;
            if (flag == "--rounds") rounds_ = std::atoi(value.c_str());
            if (rounds_ <= 0) throw UsageError("--rounds needs a positive number");
        }
    }
    const std::string& configPath() const { return configPath_; }
    const std::string& exportMode() const { return exportMode_; }
    int rounds() const { return rounds_; }

private:
    std::string configPath_ = "telemetryd.conf";
    std::string exportMode_;  // overrides the config file
    int rounds_ = 3;
};

class Config {
public:
    using dependencies = keel::uses<CliArgs>;
    explicit Config(dependencies d) : path_(d.get<CliArgs>().configPath()) {
        const std::string& mode = d.get<CliArgs>().exportMode();
        exportMode_ = mode.empty() ? "http" : mode;
    }

    const std::string& path() const { return path_; }
    const std::vector<std::string>& devices() const { return devices_; }
    int workers() const { return workers_; }
    const std::string& endpoint() const { return endpoint_; }
    const std::string& dataDir() const { return dataDir_; }
    const std::string& exportMode() const { return exportMode_; }  // "http", "file" or "off"

private:
    std::string path_;
    // A real agent parses the file at path_. Fixed values here.
    std::vector<std::string> devices_ = {"imu0", "gps0", "baro0"};
    int workers_ = 2;
    std::string endpoint_ = "collector.local:9000";
    std::string dataDir_ = "/var/lib/telemetryd";
    std::string exportMode_;
};

class Logger {
public:
    using dependencies = keel::uses<Config>;
    explicit Logger(dependencies d) { info("logger up, config " + d.get<Config>().path()); }
    ~Logger() { info("logger down"); }

    void info(const std::string& message) const {
        std::lock_guard lock(mutex_);
        std::printf("[info] %s\n", message.c_str());
    }

private:
    mutable std::mutex mutex_;
};

// --- DeviceManager, WorkerPool, Aggregator: as in the first post ---------------
class DeviceManager {
public:
    using dependencies = keel::uses<Config, Logger>;
    explicit DeviceManager(dependencies d) : logger_(d.get<Logger>()), devices_(d.get<Config>().devices()) {
        for (const auto& name : devices_) logger_.info("opened " + name);
    }
    ~DeviceManager() {
        for (const auto& name : devices_) logger_.info("closed " + name);
    }

    std::size_t count() const { return devices_.size(); }
    double read(std::size_t device) { return 10.0 * static_cast<double>(device + 1) + static_cast<double>(++reads_ % 3); }

private:
    const Logger& logger_;
    std::vector<std::string> devices_;
    std::atomic<int> reads_{0};
};

class WorkerPool {
public:
    using dependencies = keel::uses<Config, Logger>;
    explicit WorkerPool(dependencies d) : logger_(d.get<Logger>()) {
        const int n = d.get<Config>().workers();
        for (int i = 0; i < n; ++i) threads_.emplace_back([this] { work(); });
        logger_.info("worker pool up, " + std::to_string(n) + " threads");
    }
    ~WorkerPool() {
        {
            std::lock_guard lock(mutex_);
            done_ = true;
        }
        wake_.notify_all();
        for (auto& t : threads_) t.join();
        logger_.info("worker pool down");
    }

    std::future<double> submit(std::function<double()> task) {
        std::packaged_task<double()> job(std::move(task));
        auto result = job.get_future();
        {
            std::lock_guard lock(mutex_);
            queue_.push(std::move(job));
        }
        wake_.notify_one();
        return result;
    }

private:
    void work() {
        for (;;) {
            std::packaged_task<double()> job;
            {
                std::unique_lock lock(mutex_);
                wake_.wait(lock, [this] { return done_ || !queue_.empty(); });
                if (done_ && queue_.empty()) return;
                job = std::move(queue_.front());
                queue_.pop();
            }
            job();
        }
    }

    const Logger& logger_;
    std::vector<std::thread> threads_;
    std::queue<std::packaged_task<double()>> queue_;
    std::mutex mutex_;
    std::condition_variable wake_;
    bool done_ = false;
};

class Aggregator {
public:
    using dependencies = keel::uses<DeviceManager, WorkerPool, Logger>;
    explicit Aggregator(dependencies d) : devices_(d.get<DeviceManager>()), pool_(d.get<WorkerPool>()) {
        d.get<Logger>().info("aggregating " + std::to_string(devices_.count()) + " devices");
    }

    double collect() {
        std::vector<std::future<double>> reads;
        for (std::size_t d = 0; d < devices_.count(); ++d) {
            reads.push_back(pool_.submit([this, d] { return devices_.read(d); }));
        }
        double sum = 0;
        for (auto& r : reads) sum += r.get();
        return sum / static_cast<double>(reads.size());
    }

private:
    DeviceManager& devices_;
    WorkerPool& pool_;
};

// --- The interface, and the export loop that uses it ---------------------------
struct Exporter {
    virtual ~Exporter() = default;
    virtual void send(double mean) = 0;
};

#ifdef SHOW_NOT_IN_EVERY_RUN
class TlsContext;
#endif

class Publisher {
public:
#ifndef SHOW_NOT_IN_EVERY_RUN
    using dependencies = keel::uses<Aggregator, Exporter, CliArgs>;
#else
    using dependencies = keel::uses<Aggregator, Exporter, CliArgs, TlsContext>;
#endif
    explicit Publisher(dependencies d)
        : aggregator_(d.get<Aggregator>()), exporter_(d.get<Exporter>()), rounds_(d.get<CliArgs>().rounds()) {}

    int run() {
        for (int i = 0; i < rounds_; ++i) exporter_.send(aggregator_.collect());
        return 0;
    }

private:
    Aggregator& aggregator_;
    Exporter& exporter_;
    int rounds_;
};

// --- Storage: local disk, on every device --------------------------------------
class Storage {
public:
    using dependencies = keel::uses<Config, Logger>;
    explicit Storage(dependencies d) : logger_(d.get<Logger>()), dir_(d.get<Config>().dataDir()) {
        logger_.info("storage at " + dir_);
    }

    void append(const std::string& file, const std::string& line) {
        logger_.info("append to " + dir_ + "/" + file + ": " + line);  // a real one writes it
    }

private:
    const Logger& logger_;
    std::string dir_;
};

// --- TlsContext: only in the HTTP option --------------------------------------------
// Offline devices have no client certificate; this is never built there.
class TlsContext {
public:
    using dependencies = keel::uses<Config, Logger>;
    explicit TlsContext(dependencies d) : certificate_("client.pem") {  // a real one loads and checks the file
        d.get<Logger>().info("tls: loaded " + certificate_ + " for " + d.get<Config>().endpoint());
    }

    const std::string& certificate() const { return certificate_; }

private:
    std::string certificate_;
};

// --- The options: plain providers of Exporter, as in the build variants ---------
class HttpExporter : public Exporter {
public:
    using dependencies = keel::uses<Config, Logger, TlsContext>;
    using provides = keel::implements<Exporter>;
    explicit HttpExporter(dependencies d)
        : endpoint_(d.get<Config>().endpoint()), logger_(d.get<Logger>()), tls_(d.get<TlsContext>()) {}

    void send(double mean) override {
        logger_.info("POST https://" + endpoint_ + "/summary (" + tls_.certificate() + "): mean=" + std::to_string(mean));
    }

private:
    std::string endpoint_;
    const Logger& logger_;
    const TlsContext& tls_;
};

class FileExporter : public Exporter {
public:
    using dependencies = keel::uses<Storage>;
    using provides = keel::implements<Exporter>;
    explicit FileExporter(dependencies d) : storage_(d.get<Storage>()) {}

    void send(double mean) override { storage_.append("summary.log", "mean=" + std::to_string(mean)); }

private:
    Storage& storage_;
};

// The null object: export is off, and Publisher doesn't need to know.
class NullExporter : public Exporter {
public:
    using provides = keel::implements<Exporter>;
    void send(double) override {}  // drop it
};

// --- The choice -------------------------------------------------------------------
using Http = keel::bundle<HttpExporter, TlsContext>;

struct ExportBackend : keel::choice<Http, FileExporter, NullExporter> {
    static selection choose(const Config& config) {
        const std::string& mode = config.exportMode();  // --export overrides the file
        if (mode == "http") return select<Http>();
        if (mode == "file") return select<FileExporter>();
        if (mode == "off") return select<NullExporter>();
        throw std::runtime_error("unknown export mode '" + mode + "' in " + config.path());
    }
};

// --- The composition root -------------------------------------------------------
using Telemetryd = keel::app<keel::composition<keel::external<CliArgs>, keel::boot<Config>, Publisher, ExportBackend,
                                               Storage, Aggregator, WorkerPool, DeviceManager, Logger>>;

int main(int argc, char** argv) try {
    CliArgs args(argc, argv);  // throws UsageError
#ifdef PRINT_DOT
    Telemetryd app(args);  // constructs boot, chooses, constructs the rest
    std::printf("%s", app.to_dot().c_str());
    return 0;
#else
    return keel::run<Telemetryd>(&Publisher::run, args);
#endif
} catch (const std::exception& e) {
    std::fprintf(stderr, "telemetryd: %s\n", e.what());
    return 1;
}
```

Decide at compile time what you can. Declare where you can't.

> Next (WIP): what the linker does to your components.
