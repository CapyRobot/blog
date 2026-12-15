---
title: A Tour of keel
id: a-tour-of-keel
date: 2027-01-20
tags:
 - C++
 - keel
enable_comments: true
description: "Every major feature of keel 0.3, one short snippet each, and four complete applications: a robot arm cell, a vehicle data logger, an industrial gateway and a drone."
---

<!--
OPEN ITEMS (draft 1, 2026-12-15)
- [ ] Sources: blog/05-keel-tour/examples/. tour.cpp is every snippet in the feature sections
      (each "--- [name]" block), and its runs are quoted as printed (macOS, Apple clang 17, keel v0.3.0).
      tour_errors.cpp has the error gallery (-DERROR=1..8). use_cases/*.cpp are declarations only,
      checked with -fsyntax-only (every app instantiated, every composition behind require_valid).
- [ ] Compiler Explorer: paste tour.cpp with the include switched to
      https://raw.githubusercontent.com/mcreduardo/keel/refs/tags/v0.3.0/keel.hpp, a fixed Clang, -std=c++20,
      and put the short link where the TODO says.
- [ ] The policy timings (74 / 43 / 43 ms) come from the sleeps in tour.cpp (40 ms database, 25 ms redis), on my laptop.
- [ ] Date and place: not part of the series, so no series list. The series is advertised in the intro.
-->

This is a quick tour of [keel](https://github.com/mcreduardo/keel), a C++20 library for composing applications from components with compile-time checked dependencies. Every major feature gets a short snippet, and four complete applications at the end show them working together. Lots of code, little text.

> If you want the reasoning behind it, I wrote a series, *Structuring a C++ Application*, that goes slowly through the concepts, the alternatives, and how keel got to this design. Start with {% post_link keel_1 %}.

The snippets build one small service, `shortlink`, a URL shortener. It has a database, a key-value store that is Redis or in memory, a health endpoint, and an HTTP server. The whole program is on Compiler Explorer <!-- TODO: short link -->.

---

## Components and Dependencies

### A component

A component is a plain class. It declares what it uses, and takes it in its constructor. No base class, no registration, no macros.

```cpp
// No dependencies: default-constructed.
class Logger {
public:
    Logger() { log("logger up"); }
    ~Logger() { log("logger down"); }
    void info(const std::string& line) { log("  " + line); }
};

// Declares what it uses, and takes it in its constructor.
class Config {
public:
    using dependencies = keel::uses<CliArgs, Logger>;
    explicit Config(dependencies d) : args_(d.get<CliArgs>()) {
        d.get<Logger>().info("config: store=" + store());
    }
    std::string store() const { return args_.value("--store", "redis"); }
    bool databaseDown() const { return args_.has("--db-down"); }
private:
    const CliArgs& args_;
};
```

`d.get<T>()` compiles only for a `T` in the list. The component keeps what it needs; after the constructor, there are no lookups.

### Optional dependencies: `keel::optional<T>`

```cpp
// The business logic: depends on the interface, and on Metrics only if it's there.
class Links {
public:
    using dependencies = keel::uses<KeyValueStore, Database, keel::optional<Metrics>>;
    explicit Links(dependencies d)
        : store_(d.get<KeyValueStore>()), database_(d.get<Database>()), metrics_(d.find<Metrics>()) {}

    std::string shorten(const std::string& url) {
        const std::string code = "s" + std::to_string(++next_);
        store_.put(code, url);
        database_.save(code, url);
        if (metrics_) metrics_->count("shortened");  // nullptr when Metrics isn't composed
        return code;
    }
    std::string resolve(const std::string& code) { return store_.get(code); }

private:
    KeyValueStore& store_;
    Database& database_;
    Metrics* metrics_;
    int next_ = 0;
};
```

`d.find<T>()` returns a pointer. If `Metrics` is composed, it's constructed first; if not, `Links` gets `nullptr`.

### Interfaces: `keel::implements<I>`

`Links` asked for a `KeyValueStore`, an interface. A component that provides it says so:

```cpp
struct KeyValueStore {
    virtual ~KeyValueStore() = default;
    virtual void put(const std::string& key, const std::string& value) = 0;
    virtual std::string get(const std::string& key) = 0;
};

class RedisStore : public KeyValueStore, public HealthCheck {
public:
    using dependencies = keel::uses<RedisConnection>;
    using provides = keel::implements<KeyValueStore, HealthCheck>;
    explicit RedisStore(dependencies) {}
    void put(const std::string& key, const std::string& value) override { data_[key] = value; }
    std::string get(const std::string& key) override { return data_[key]; }
    std::string name() const override { return "redis"; }
    bool healthy() const override { return true; }
private:
    std::map<std::string, std::string> data_;  // stands in for the server
};

class InMemoryStore : public KeyValueStore {
public:
    using provides = keel::implements<KeyValueStore>;
    void put(const std::string& key, const std::string& value) override { data_[key] = value; }
    std::string get(const std::string& key) override { return data_[key]; }
private:
    std::map<std::string, std::string> data_;
};
```

A dependency on `KeyValueStore` resolves to the one composed component that declares it. None, or two, is a compile error.

### Every provider: `keel::all<I>`

```cpp
// Anything that reports into /health.
struct HealthCheck {
    virtual ~HealthCheck() = default;
    virtual std::string name() const = 0;
    virtual bool healthy() const = 0;
};

class HealthEndpoint {
public:
    using dependencies = keel::uses<keel::all<HealthCheck>>;
    explicit HealthEndpoint(dependencies d) : checks_(d.all<HealthCheck>()) {}
    std::string report() const {
        std::string out;
        for (HealthCheck* check : checks_) out += check->name() + (check->healthy() ? ":ok " : ":FAIL ");
        return out;
    }
private:
    std::span<HealthCheck* const> checks_;  // every provider that was built, in construction order
};
```

`Database` and `RedisStore` both provide `HealthCheck`. Add a third, and it reports without touching `HealthEndpoint`. `keel::optional<keel::all<I>>` allows none.

### Ordering without access: `keel::after<T>`

```cpp
class HttpServer {
public:
    using dependencies = keel::uses<Links, HealthEndpoint, Logger>;
    using ordering = keel::after<Migrations>;  // serve only once the schema is current; never calls it
    /* ... */
};
```

`HttpServer` comes up after `Migrations` and goes down before it, but can't reach it. If `Migrations` isn't composed, the edge is simply not there.

### Classes you can't change

A vendor class has no `dependencies` alias, and you can't add one. Declare it from outside:

```cpp
namespace vendor {
class AuditTrail {
public:
    explicit AuditTrail(Logger& logger) : logger_(logger) { logger_.info("audit: opened"); }
    ~AuditTrail() { logger_.info("audit: closed"); }
private:
    Logger& logger_;
};
}  // namespace vendor

// Declared from outside: it gets plain parameters, one per entry.
template <>
struct keel::dependencies<vendor::AuditTrail> : keel::uses<Logger> {};
```

`keel::ordering<C>`, `keel::provides<C>` and `keel::lifecycle<C>` work the same way. When the vendor's constructor takes plain values, not components, subclass it instead; the industrial gateway below does.

### Is it a component? `keel::component<C>`

```cpp
static_assert(keel::component<Database>);
static_assert(keel::component<vendor::AuditTrail>);
static_assert(!keel::component<KeyValueStore>);  // abstract: not something keel can build
```

A concept that checks a class on its own: its declarations, its constructor, a `noexcept` destructor. Whether its dependencies exist is the composition's job.

## Composition

### A composition and an app

```cpp
using Storage = keel::bundle<Database, Migrations>;

using Parts = keel::composition<keel::external<CliArgs>, keel::boot<Config, Logger>, StoreChoice, Storage, Links,
                                HealthEndpoint, HttpServer, Metrics, vendor::AuditTrail>;
using Shortlink = keel::app<Parts>;
```

```cpp
int main(int argc, char** argv) try {
    CliArgs args(argc, argv);
    return keel::run<Shortlink>(&HttpServer::serve, args);
} catch (const std::exception& e) {
    std::fprintf(stderr, "shortlink: %s\n", e.what());
    return 1;
}
```

The list is in any order. keel computes the construction order from the declarations, at compile time, and checks the whole graph: every dependency present, exactly one provider, no cycles. `keel::run` constructs, brings every stage up, calls `HttpServer::serve`, brings the stages down and destroys, in reverse:

```
$ ./shortlink
logger up
  config: store=redis
  database: connected
  migrations: schema at v3
  audit: opened
  redis: connected
  http: listening on :8080
  POST /shorten -> s1
  GET /s1 -> https://example.com/a/very/long/path
  GET /health -> database:ok redis:ok
  http: draining connections
  redis: disconnected
  audit: closed
  database: disconnected
logger down
```

### Externals: `keel::external<T>`

```cpp
// Owned by main(): keel never constructs it.
class CliArgs {
public:
    CliArgs(int argc, char** argv) : args_(argv + 1, argv + argc) {}
    /* ... */
};
```

An external is passed to the app by reference, in the order listed (`keel::run<Shortlink>(fn, args)`), and components use it like any other dependency.

### Bundles: `keel::bundle<Cs...>`

`Storage` above is a bundle: a name for a group of components, expanded in place. Use it to share a group between compositions, or to make an option of a choice out of several components.

### Build variants and guards

```cpp
// Two compositions, chosen before anything is built, both checked even if this build uses one.
using Production = keel::composition<keel::external<CliArgs>, Config, Logger, Redis, Storage, Links, HealthEndpoint,
                                     HttpServer>;
using Development = keel::composition<keel::external<CliArgs>, Config, Logger, InMemoryStore, Storage, Links,
                                      HealthEndpoint, HttpServer>;
static_assert(keel::require_valid<Production>);
static_assert(keel::require_valid<Development>);
static_assert(!keel::is_valid<keel::composition<Links, Database>>);  // no KeyValueStore: not valid, no error
```

`require_valid` is `true` or the error the app would give. `is_valid` is a plain `bool`, never an error.

## Lifecycle

### Construction, destruction, and rollback

The constructor is the initialization and the destructor the cleanup. If a constructor throws, keel destroys what was built, in reverse, and rethrows the exception unchanged:

```
$ ./shortlink --db-down
logger up
  config: store=redis
logger down
shortlink: database: connection refused
```

### Stages: `keel::start_stop`

Some work must wait until everything is constructed: accepting connections, starting threads. A component opts into a stage:

```cpp
class HttpServer {
public:
    using dependencies = keel::uses<Links, HealthEndpoint, Logger>;
    using ordering = keel::after<Migrations>;  // serve only once the schema is current; never calls it
    using lifecycle = keel::stages<keel::start_stop>;
    explicit HttpServer(dependencies d)
        : links_(d.get<Links>()), health_(d.get<HealthEndpoint>()), logger_(d.get<Logger>()) {}

    void start() { logger_.info("http: listening on :8080"); }
    void stop() noexcept { logger_.info("http: draining connections"); }

    int serve() {
        const std::string code = links_.shorten("https://example.com/a/very/long/path");
        logger_.info("POST /shorten -> " + code);
        logger_.info("GET /" + code + " -> " + links_.resolve(code));
        logger_.info("GET /health -> " + health_.report());
        return 0;
    }

private:
    Links& links_;
    HealthEndpoint& health_;
    Logger& logger_;
};
```

`start()` runs after every constructor, in dependency order; `stop()` before any destructor, in reverse. `stop()` must be `noexcept`. If a `start()` throws, the components that already started are stopped, then everything is destroyed.

### Your own stages

A stage is a type with a name, an `up` and a `noexcept` `down`. This one, from the robot arm cell below, homes every axis before anything starts:

```cpp
struct homing {
    static constexpr std::string_view name = "homing";
    static void up(auto& c) requires requires { c.home(); } { c.home(); }
    static void down(auto& c) noexcept requires requires { c.park(); } { c.park(); }
};

using CellStages = keel::stages<homing, keel::start_stop>;  // every axis homes before anything starts
using Certified = keel::app<keel::composition<Cell, SafetyPlc>, CellStages>;
```

A component lists the stages it takes part in, `using lifecycle = keel::stages<homing, keel::start_stop>;`, and the app lists them in the order they come up.

### `run`

```cpp
keel::run<Shortlink>(&HttpServer::serve, args);  // a member function of a component or an interface
app.run([] { /* wait for a signal */ return 0; });  // or any callable, fn() or fn(app&)
```

`run` brings every stage up, calls `fn`, and brings them down, even if `fn` throws. It returns `fn`'s result.

## Decisions at Runtime

### `keel::boot<>` and `keel::choice<>`

Which store to use is in the configuration, read at runtime. A choice lists the options and picks one:

```cpp
using Redis = keel::bundle<RedisStore, RedisConnection>;

struct StoreChoice : keel::choice<Redis, InMemoryStore> {
    static selection choose(const Config& config) {
        if (config.store() == "redis") return select<Redis>();
        if (config.store() == "memory") return select<InMemoryStore>();
        throw std::runtime_error("unknown store '" + config.store() + "'");
    }
};
```

`choose` reads `Config`, so `Config` and what it needs are `keel::boot<Config, Logger>` in the composition: built first. Then keel calls `choose`, then builds the rest. Only the picked option is built:

```
$ ./shortlink --store memory
logger up
  config: store=memory
  database: connected
  migrations: schema at v3
  audit: opened
  http: listening on :8080
  POST /shorten -> s1
  GET /s1 -> https://example.com/a/very/long/path
  GET /health -> database:ok
  http: draining connections
  audit: closed
  database: disconnected
logger down

$ ./shortlink --store disk
logger up
  config: store=disk
logger down
shortlink: unknown store 'disk'
```

No Redis connection in the first run, and `/health` has one check fewer. In the second, only boot was built, so only boot rolls back.

The compiler checks every combination of picks: a component in the main list can't require something that only one option has. That's the `NotInEveryRun` error below.

### An empty option: `keel::none`

```cpp
// Some sites forbid an HTTP port on the plant network: nothing depends on the UI, so it can be absent.
struct Ui : keel::choice<WebUi, keel::none> {
    static selection choose(const Config& config) {
        return config.get("ui") == "off" ? select<keel::none>() : select<WebUi>();
    }
};
```

A component that can work without it declares `keel::optional<WebUi>`.

## Execution Policies

The third parameter of `keel::app` decides on which threads components are built and brought up. The order never changes.

```cpp
using Shortlink = keel::app<Parts>;  // keel::sequential: everything on the calling thread
using ShortlinkThreaded = keel::app<Parts, keel::stages<keel::start_stop>, keel::own_thread<Database>>;
using ShortlinkParallel = keel::app<Parts, keel::stages<keel::start_stop>, keel::parallel>;
```

`own_thread<C>` gives `C` a thread of its own, for its constructor, stages and destructor, while the calling thread builds the rest. `parallel` builds independent components at the same time, and brings them down on the calling thread. With a 40 ms database connection and a 25 ms Redis connection:

```
sequential 74 ms, own_thread<Database> 43 ms, parallel 43 ms
```

When a startup bug smells like a race, run the same app on one thread, in construction order:

```cpp
ShortlinkThreaded app(keel::disable_async_for_debugging, args);  // everything on this thread
```

The thread safety of what the components do is yours. keel only guarantees that a component is fully constructed before anything that depends on it starts.

## Testing

### A component, by hand

A component takes its dependencies in its constructor, so a unit test constructs it directly, with fakes. No app:

```cpp
// A fake: a small working implementation of the interface.
class FakeStore : public KeyValueStore {
public:
    using provides = keel::implements<KeyValueStore>;
    void put(const std::string& key, const std::string& value) override { data[key] = value; }
    std::string get(const std::string& key) override { return data[key]; }
    std::map<std::string, std::string> data;
};

void linksStoresWhatItShortens(Database& database) {
    FakeStore store;
    Links links({store, database, nullptr});  // KeyValueStore&, Database&, Metrics* (optional)
    const std::string code = links.shorten("https://example.com");
    expect(store.data[code] == "https://example.com");
}
```

### Compose less, stage by stage

An integration test is a smaller composition, checked like the real one. `keel::testing` brings one stage up or down at a time:

```cpp
void serverAnswersHealth(CliArgs& args) {
    keel::app<keel::composition<keel::external<CliArgs>, Config, Logger, FakeStore, Storage, Links, HealthEndpoint,
                                HttpServer>>
        app(args);
    keel::testing::up<keel::start_stop>(app);  // one stage, under the test's control
    expect(app.get<HealthEndpoint>().report() == "database:ok ");
    keel::testing::down<keel::start_stop>(app);
}
```

Leave something out, and the compiler lists what's missing: the test's to-do list.

## Inspection

### The order: `init_order()`

```cpp
for (std::string_view name : Shortlink::init_order()) std::printf("%.*s\n", int(name.size()), name.data());
```

```
CliArgs
Logger
Config
Database
Migrations
Metrics
vendor::AuditTrail
RedisConnection
RedisStore
HealthEndpoint
InMemoryStore
Links
HttpServer
```

A `constexpr` array, every option included. Print it at startup, and a log from the field says what came up before what.

### What took time: `timings()`

```cpp
Shortlink app(args);
app.run(&HttpServer::serve);
for (const keel::timing& t : app.timings()) {
    std::printf("%-18.*s %-9.*s %-10.*s %5.1f ms\n", int(t.component.size()), t.component.data(),
                int(keel::to_string(t.step).size()), keel::to_string(t.step).data(), int(t.stage.size()),
                t.stage.data(), t.duration.count() / 1e6);
}
```

```
Logger             construct              0.0 ms
Config             construct              0.0 ms
Database           construct             45.0 ms
Migrations         construct              0.0 ms
Metrics            construct              0.0 ms
vendor::AuditTrail construct              0.0 ms
RedisConnection    construct             30.0 ms
RedisStore         construct              0.0 ms
HealthEndpoint     construct              0.0 ms
Links              construct              0.0 ms
HttpServer         construct              0.0 ms
HttpServer         up        start_stop   0.0 ms
HttpServer         down      start_stop   0.0 ms
```

### The graph: `to_dot()`

`app.to_dot()` prints the dependency graph for Graphviz, with externals, boot components, interfaces, choices, and what wasn't picked:

![shortlink's dependency graph from to_dot(): interfaces label the edges, optional dependencies are dashed, ordering edges dotted, and InMemoryStore is gray because it wasn't picked](/images/posts/keel_tour/shortlink.svg)
<!-- diagram source: blog/05-keel-tour/shortlink.dot, from ./tour --dot (log lines removed). Render: dot -Tsvg shortlink.dot -o shortlink.svg -->

### The graph as data: `result()`

```cpp
constexpr auto graph = Parts::result();  // computed at compile time; no app, nothing constructed
for (const keel::edge& e : graph.edges) {
    std::printf("%.*s -> %.*s\n", int(graph.nodes[e.from].name.size()), graph.nodes[e.from].name.data(),
                int(graph.nodes[e.to].name.size()), graph.nodes[e.to].name.data());
}
```

Use it for a CI tool that snapshots the graph, or for architecture rules checked at compile time; the industrial gateway below has one.

## Several Instances of One Class: `keel::named`

A component type exists once per application. For two serial ports, give each instance a type:

```cpp
// One class, one instance per port: each reads its own config section ("gps.device", "radio.device").
class Uart {
public:
    using dependencies = keel::uses<Config>;
    Uart(dependencies d, std::string_view instance);
};
using GpsUart = keel::named<Uart, "gps">;
using RadioUart = keel::named<Uart, "radio">;
```

## When It Doesn't Compile

Each mistake is one error, named, at compile time. Trimmed from Clang:

```
// A dependency nobody provides.
'fixed<keel::detail::MissingDependency<Database, Logger>>': keel: missing dependency: the Component in
MissingDependency<Component, Dependency> needs Dependency, and no component of the composition is or provides it.

// d.get<Logger>() in a class that doesn't list Logger.
'detail::alwaysFalse<Logger>': keel: get<T>() requires T in this class's keel::uses<...>

// Database uses Migrations, which uses Database.
'fixed<keel::detail::DependencyCycle<keel::detail::TypeList<Migrations, Database>>>': keel: dependency cycle among
the components in DependencyCycle<TypeList<...>>

// RedisStore and InMemoryStore both composed.
'fixed<keel::detail::AmbiguousDependency<Links, KeyValueStore, keel::detail::TypeList<RedisStore, InMemoryStore>>>':
keel: ambiguous dependency: ...

// Links requires RedisConnection, which only the Redis option has.
'fixed<keel::detail::NotInEveryRun<Links, RedisConnection, StoreChoice>>': keel: the Component in
NotInEveryRun<Component, T, Choice> requires T (...), and T, or every provider of it, is in options of Choice that
may not be picked when Component is there. ...

// RedisStore derives from KeyValueStore but forgot keel::implements<KeyValueStore>.
'fixed<keel::detail::UndeclaredProvider<Links, KeyValueStore, RedisStore>>': keel: ... Derived derives from T
without providing it: keel matches exact types, so Derived isn't used as a T.

// HttpServer(Links&) instead of HttpServer(dependencies).
'fixed<keel::detail::ConstructorMismatch<HttpServer, keel::uses<Links>>>': keel: the Component in
ConstructorMismatch<Component, Dependencies> can't be constructed the way keel constructs it: ...

// void stop() without noexcept.
'fixed<keel::detail::CannotDoStage<HttpServer, keel::start_stop>>': keel: ... (keel::start_stop needs
`void start()` and `void stop() noexcept`)
```

## Use Cases

Four applications from different domains, each using a different part of keel. They're declarations only: the function bodies are the part you'd write. Every composition is checked by the compiler. `CliArgs`, `Logger` and `Config` are as above, with `Config::get(key)`.

### A robot arm cell: custom stages, ordering, build variants

Before the arm moves, every axis homes, and only after the operator confirms. Which gripper is mounted is configuration; whether safety is real is not.

```cpp
struct homing {
    static constexpr std::string_view name = "homing";
    static void up(auto& c) requires requires { c.home(); } { c.home(); }
    static void down(auto& c) noexcept requires requires { c.park(); } { c.park(); }
};

class ArmDriver {
public:
    using dependencies = keel::uses<Fieldbus, SafetyMonitor, OperatorPanel, Logger>;
    using lifecycle = keel::stages<homing, keel::start_stop>;
    explicit ArmDriver(dependencies d);
    void home();             // asks the operator first; throws if declined
    void park() noexcept;
    void start();            // the servo loop
    void stop() noexcept;
};

class TwoFingerGripper : public Gripper {
public:
    using dependencies = keel::uses<Fieldbus>;
    using provides = keel::implements<Gripper>;
    using ordering = keel::after<ArmDriver>;  // homes after the arm; never calls it
    using lifecycle = keel::stages<homing>;
    explicit TwoFingerGripper(dependencies d);
    void close(double force) override;
    void open() override;
    void home();
    void park() noexcept;
};

class SuctionCup : public Gripper {  // nothing to home
public:
    using dependencies = keel::uses<VacuumPump>;
    using provides = keel::implements<Gripper>;
    explicit SuctionCup(dependencies d);
    void close(double force) override;
    void open() override;
};

// Which gripper is mounted is a configuration decision.
struct MountedTool : keel::choice<TwoFingerGripper, keel::bundle<SuctionCup, VacuumPump>> {
    static selection choose(const Config& config);
};

using Cell = keel::bundle<keel::external<CliArgs>, keel::boot<Config, Logger>, Fieldbus, OperatorPanel, ArmDriver,
                          MountedTool, PickAndPlace>;
using CellStages = keel::stages<homing, keel::start_stop>;  // every axis homes before anything starts

// Safety is not: a config line must never turn it into a simulation. Two builds.
using Certified = keel::app<keel::composition<Cell, SafetyPlc>, CellStages>;
using Development = keel::app<keel::composition<Cell, SimSafety>, CellStages>;
static_assert(keel::require_valid<keel::composition<Cell, SafetyPlc>, CellStages>);
static_assert(keel::require_valid<keel::composition<Cell, SimSafety>, CellStages>);

int main(int argc, char** argv) {
    CliArgs args(argc, argv);
    // homing, start, the lambda, then stop and park. Declined by the operator: parks what homed, rethrows.
    return keel::run<Certified>([] { /* until the operator stops the cell */ return 0; }, args);
}

// Homing alone, on the development build: nothing starts.
void homesWithoutStarting(CliArgs& args) {
    Development cell(args);
    keel::testing::up<homing>(cell);
    keel::testing::down<homing>(cell);
}
```

`PickAndPlace` requires a `Gripper`, and every option of `MountedTool` provides one, so it compiles. The suction cup takes no part in homing; the stage skips it.

### A vehicle data logger: every provider, a parallel startup

The SSD's file system check and the modem's network registration are slow and independent. Health reports whatever was built.

```cpp
class Ssd : public HealthCheck {
public:
    using dependencies = keel::uses<Config, Logger>;
    using provides = keel::implements<HealthCheck>;
    explicit Ssd(dependencies d);  // mounts and checks the file system: slow
    std::string_view name() const override;
    bool healthy() const override;
};

class CellularModem : public HealthCheck {
public:
    using dependencies = keel::uses<Config, Logger>;
    using provides = keel::implements<HealthCheck>;
    explicit CellularModem(dependencies d);  // registers on the network: slow
    std::string_view name() const override;
    bool healthy() const override;
};

struct Destination : keel::choice<keel::bundle<LocalRecorder, Ssd>, keel::bundle<Uploader, CellularModem>> {
    static selection choose(const Config& config);
};

class TimeSync {  // disciplines the system clock from GNSS
public:
    using dependencies = keel::uses<Config, Logger>;
    using lifecycle = keel::stages<keel::start_stop>;
    explicit TimeSync(dependencies d);
    void start();
    void stop() noexcept;
};

class Recorder {
public:
    using dependencies = keel::uses<BusSource, RecordingSink, Logger>;
    using ordering = keel::after<TimeSync>;  // its timestamps read the system clock
    using lifecycle = keel::stages<keel::start_stop>;
    explicit Recorder(dependencies d);
    void start();
    void stop() noexcept;
};

// Every health check that was built: the SSD or the modem, whichever was picked.
class Health {
public:
    using dependencies = keel::uses<keel::all<HealthCheck>, Logger>;
    explicit Health(dependencies d);  // d.all<HealthCheck>(): a std::span<HealthCheck* const>
};

using Parts = keel::composition<keel::external<CliArgs>, keel::boot<Config, Logger>, Destination, CanSource,
                                CanInterface, TimeSync, Recorder, Health>;
// The file system check and the modem registration overlap: independent constructors run at the same time.
using DataLogger = keel::app<Parts, keel::stages<keel::start_stop>, keel::parallel>;
static_assert(keel::require_valid<Parts>);

int main(int argc, char** argv) {
    CliArgs args(argc, argv);
    if (args.has("--debug")) {  // one thread, construction order: for a startup bug that smells like a race
        return keel::run<DataLogger>([] { return 0; }, keel::disable_async_for_debugging, args);
    }
    return keel::run<DataLogger>([] { /* record until the ignition turns off */ return 0; }, args);
}
```

`keel::all<HealthCheck>` is fine with providers that live in options: it requires at least one, and every option of `Destination` brings one.

### An industrial gateway: a vendor library, an empty option, a rule on the graph

The gateway reads tags from the plant over OPC UA or Modbus and keeps a history. The OPC UA stack is a vendor's, and its constructors take plain values.

```cpp
namespace opcua {  // a vendor's OPC UA stack: no keel, can't be changed
class Session {
public:
    Session(const std::string& endpoint, int timeoutMs);
};
class Client {
public:
    explicit Client(Session& session);
    double readValue(const std::string& nodeId);
    void beginSubscriptions();
    void endSubscriptions() noexcept;
};
}  // namespace opcua

// Adapted by subclassing: the subclass adds the constructor keel calls, and the lifecycle.
class PlantSession : public opcua::Session {
public:
    using dependencies = keel::uses<Config>;
    explicit PlantSession(dependencies d) : opcua::Session(d.get<Config>().get("opcua.endpoint"), 2000) {}
};

class PlantClient : public opcua::Client {
public:
    using dependencies = keel::uses<PlantSession>;
    using provides = keel::implements<opcua::Client>;  // dependents ask for the vendor's type
    using lifecycle = keel::stages<keel::start_stop>;
    explicit PlantClient(dependencies d) : opcua::Client(d.get<PlantSession>()) {}
    void start() { beginSubscriptions(); }
    void stop() noexcept { endSubscriptions(); }
};

struct Southbound : keel::choice<keel::bundle<OpcUaTags, PlantClient, PlantSession>, keel::bundle<ModbusRtu, SerialLine>> {
    static selection choose(const Config& config);
};

// Some sites forbid an HTTP port on the plant network: nothing depends on the UI, so it can be absent.
struct Ui : keel::choice<WebUi, keel::none> {
    static selection choose(const Config& config) {
        return config.get("ui") == "off" ? select<keel::none>() : select<WebUi>();
    }
};

class Poller {
public:
    using dependencies = keel::uses<TagSource, Historian, Logger, keel::optional<WebUi>>;
    using lifecycle = keel::stages<keel::start_stop>;
    explicit Poller(dependencies d);  // pushes live values to d.find<WebUi>(), if there is one
    void start();
    void stop() noexcept;
};

using GatewayParts = keel::composition<keel::external<CliArgs>, keel::boot<Config, Logger>, Southbound, Ui,
                                       Historian, Poller>;
using Gateway = keel::app<GatewayParts>;
static_assert(keel::require_valid<GatewayParts>);
```

And a rule the team cares about, checked on the graph at compile time:

```cpp
// An architecture rule on the graph, at compile time: the UI never reaches the plant, even indirectly.
template <class From, class To>
constexpr bool reaches() {
    constexpr auto graph = GatewayParts::result();
    std::array<bool, graph.nodes.size()> reached{};
    for (std::size_t i = graph.nodes.size(); i-- > 0;) {  // construction order: users come after what they use
        reached[i] = reached[i] || graph.nodes[i].name == keel::type_name<From>();
        if (!reached[i]) continue;
        if (graph.nodes[i].name == keel::type_name<To>()) return true;
        for (const keel::edge& e : graph.edges) reached[e.to] = reached[e.to] || e.from == i;
    }
    return false;
}
static_assert(!reaches<WebUi, PlantClient>() && !reaches<WebUi, SerialLine>(), "the UI never talks to the plant");
static_assert(reaches<Poller, PlantClient>());  // through OpcUaTags
```

Give `WebUi` a `PlantClient`, and keel refuses it (`NotInEveryRun`: the client only exists with OPC UA), and the rule fires too:

```
error: static assertion failed due to requirement '!reaches<WebUi, PlantClient>() && !reaches<WebUi, SerialLine>()':
the UI never talks to the plant
```

### A drone flight computer: named instances, a thread of its own, an optional dependency

Two serial ports of one class, a position source picked by a flag or the config, and an IMU whose interrupt handler must live on the thread that configured it.

```cpp
class Uart {
public:
    using dependencies = keel::uses<Config>;
    Uart(dependencies d, std::string_view instance);
};
using GpsUart = keel::named<Uart, "gps">;
using RadioUart = keel::named<Uart, "radio">;

struct Positioning : keel::choice<keel::bundle<GpsReceiver, GpsUart>, MocapClient> {
    static selection choose(const Config& config, const CliArgs& args) {
        if (args.has("--indoor")) return select<MocapClient>();  // the flag wins over the file
        return config.get("position") == "mocap" ? select<MocapClient>() : select<keel::bundle<GpsReceiver, GpsUart>>();
    }
};

class Imu {
public:
    using dependencies = keel::uses<Config, Logger>;
    using lifecycle = keel::stages<keel::start_stop>;
    explicit Imu(dependencies d);  // configures the sensor's FIFO
    void start();                  // the sampling interrupt
    void stop() noexcept;
};

class Estimator {
public:
    using dependencies = keel::uses<Imu, PositionSource>;
    explicit Estimator(dependencies d);
    void step();
};

class Geofence {
public:
    using dependencies = keel::uses<Estimator, Config, keel::optional<GpsReceiver>>;
    explicit Geofence(dependencies d);  // also checks GPS fix quality, when flying on GPS
};

using Parts = keel::composition<keel::external<CliArgs>, keel::boot<Config, Logger>, Positioning, Imu, Estimator,
                                Geofence, RadioUart, RadioLink, FlightController>;
// The IMU's interrupt handler runs on the thread that configured it: constructor, start, stop and destructor
// on one thread of its own.
using Flight = keel::app<Parts, keel::stages<keel::start_stop>, keel::own_thread<Imu>>;
static_assert(keel::require_valid<Parts>);

int main(int argc, char** argv) {
    CliArgs args(argc, argv);
    return keel::run<Flight>(&FlightController::fly, args);
}

// A unit test needs no app: construct the component with its dependencies.
class FixedPosition : public PositionSource {
public:
    bool latest(double& x, double& y, double& z) const override { x = 1; y = 2; z = 3; return true; }
};

void estimatorUsesThePosition(Imu& imu) {
    FixedPosition position;
    Estimator estimator({imu, position});
    estimator.step();
}
```

`Geofence` depends on the concrete `GpsReceiver`, which only exists in one option. As `keel::optional`, that's allowed: indoors, it gets `nullptr`.

## Where to Go Next

keel is one header, MIT-licensed, on [GitHub](https://github.com/mcreduardo/keel), with documentation for every feature here and more. It needs C++20, and CI builds it with GCC, Clang and MSVC.

For the ideas behind it, read the series from the start: {% post_link keel_1 %}.

The tour's complete program is on [Compiler Explorer](https://godbolt.org/) <!-- TODO: short link -->.

If you port something real to keel, an application or just a slice of one, [open an issue](https://github.com/mcreduardo/keel/issues) with the composition. I'll review it and help you get it right.
