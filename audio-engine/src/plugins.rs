//! Effets écrits par l'utilisateur, compilés en WebAssembly et exécutés par un interpréteur isolé :
//! un plugin n'a accès qu'au bloc de son qu'on lui confie, sans fichiers, réseau ni mémoire de l'app.

use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use wasmi::{CompilationMode, Config, Engine as WasmEngine, Instance, Linker, Memory, Module, Store, StoreLimits, StoreLimitsBuilder, TypedFunc};

/// Version de l'interface attendue des plugins (`spotirust_abi`).
pub const PLUGIN_ABI: i32 = 1;
/// Trames confiées à un plugin par appel : le son traverse la rangée avec ce retard.
pub const PLUGIN_BLOCK: usize = 128;
const BLOCK_LIMIT: usize = 256;
/// Instructions permises par bloc : de quoi faire un effet très chargé, pas assez pour figer le son sur une boucle sans fin.
const FUEL_PER_BLOCK: u64 = 40_000_000;
const DESCRIBE_LIMIT: usize = 64 * 1024;
/// Mémoire permise à un plugin : sans plafond, un seul pourrait réclamer 4 Go et étouffer la machine.
const MEMORY_LIMIT: usize = 64 * 1024 * 1024;
const TABLE_LIMIT: usize = 100_000;
const TABLES_LIMIT: usize = 8;
/// Un plugin qui sort des valeurs folles est ramené à cette amplitude plutôt que d'abîmer les oreilles.
const SAMPLE_LIMIT: f32 = 4.0;

#[derive(Debug)]
pub struct PluginError(pub String);

impl std::fmt::Display for PluginError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.0)
    }
}

impl std::error::Error for PluginError {}

fn fail(context: &str) -> impl Fn(wasmi::Error) -> PluginError + '_ {
    move |error| PluginError(format!("{context} : {error}"))
}

/// Un plugin validé et compilé, prêt à être instancié autant de fois qu'il le faut.
pub struct CompiledEffect {
    engine: WasmEngine,
    module: Module,
    /// Réglages déclarés par le plugin, au format JSON produit par le kit (`{"abi":1,"params":[…]}`).
    pub description: String,
    pub param_count: usize,
    /// Valeurs que l'effet publie pour l'interface (niveaux, tempo…), lues après chaque bloc.
    pub output_count: usize,
}

const OUTPUT_LIMIT: usize = 256;

impl CompiledEffect {
    pub fn compile(bytes: &[u8]) -> Result<Self, PluginError> {
        let mut config = Config::default();
        config.consume_fuel(true);
        // Tout est traduit au chargement : rien ne se compile plus tard, dans le fil audio.
        config.compilation_mode(CompilationMode::Eager);
        let engine = WasmEngine::new(&config);
        let module = Module::new(&engine, bytes).map_err(fail("module invalide"))?;
        if let Some(import) = module.imports().next() {
            return Err(PluginError(format!("le plugin demande « {}::{} », que SpotiRust ne fournit pas", import.module(), import.name())));
        }
        let mut compiled = Self { engine, module, description: String::new(), param_count: 0, output_count: 0 };
        let mut probe = compiled.instantiate(48_000.0)?;
        let abi = probe.call_abi()?;
        if abi != PLUGIN_ABI {
            return Err(PluginError(format!("interface de plugin {abi}, SpotiRust attend la {PLUGIN_ABI} : recompile avec le kit à jour")));
        }
        compiled.description = probe.describe()?;
        compiled.param_count = count_params(&compiled.description);
        compiled.output_count = count_outputs(&compiled.description);
        if compiled.output_count > 0 && probe.outputs.is_none() {
            return Err(PluginError("le plugin déclare des sorties sans exporter « spotirust_outputs »".into()));
        }
        Ok(compiled)
    }

    fn instantiate(&self, sample_rate: f32) -> Result<Running, PluginError> {
        let limits = StoreLimitsBuilder::new().memory_size(MEMORY_LIMIT).table_elements(TABLE_LIMIT).memories(1).tables(TABLES_LIMIT).instances(1).build();
        let mut store = Store::new(&self.engine, limits);
        store.limiter(|limits| limits);
        store.set_fuel(FUEL_PER_BLOCK).map_err(fail("carburant"))?;
        let linker = Linker::<StoreLimits>::new(&self.engine);
        let instance = linker.instantiate_and_start(&mut store, &self.module).map_err(fail("instanciation"))?;
        let memory = instance.get_memory(&store, "memory").ok_or_else(|| PluginError("le plugin n'exporte pas sa mémoire".into()))?;
        let func = |name: &str| PluginError(format!("export « {name} » absent : le plugin n'a pas été construit avec export_effect!"));
        let process = instance.get_typed_func::<i32, ()>(&store, "spotirust_process").map_err(|_| func("spotirust_process"))?;
        let set = instance.get_typed_func::<(i32, f32), ()>(&store, "spotirust_set").map_err(|_| func("spotirust_set"))?;
        let buffer_at = instance.get_typed_func::<(), i32>(&store, "spotirust_buffer").map_err(|_| func("spotirust_buffer"))?;
        let outputs_at = instance.get_typed_func::<(), i32>(&store, "spotirust_outputs").ok();
        let mut running = Running { store, instance, memory, process, set, buffer: 0, outputs: None };
        running.buffer = buffer_at.call(&mut running.store, ()).map_err(fail("tampon"))? as u32 as usize;
        if let Some(outputs_at) = outputs_at {
            running.outputs = Some(outputs_at.call(&mut running.store, ()).map_err(fail("sorties"))? as u32 as usize);
        }
        running.prepare(sample_rate)?;
        Ok(running)
    }
}

fn count_params(description: &str) -> usize {
    description.matches("\"kind\":").count()
}

fn count_outputs(description: &str) -> usize {
    let Some(start) = description.find("\"output_count\":") else { return 0 };
    let digits: String = description[start + 15..].chars().skip_while(|c| c.is_whitespace()).take_while(char::is_ascii_digit).collect();
    digits.parse::<usize>().unwrap_or(0).min(OUTPUT_LIMIT)
}

struct Running {
    store: Store<StoreLimits>,
    instance: Instance,
    memory: Memory,
    process: TypedFunc<i32, ()>,
    set: TypedFunc<(i32, f32), ()>,
    buffer: usize,
    outputs: Option<usize>,
}

impl Running {
    fn read_outputs(&self, into: &[AtomicU32]) {
        let Some(start) = self.outputs else { return };
        let Some(source) = self.memory.data(&self.store).get(start..start + into.len() * 4) else { return };
        for (chunk, slot) in source.chunks_exact(4).zip(into) {
            let value = f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
            slot.store(if value.is_finite() { value } else { 0.0 }.to_bits(), Ordering::Relaxed);
        }
    }

    fn refuel(&mut self) {
        let _ = self.store.set_fuel(FUEL_PER_BLOCK);
    }

    fn call_abi(&mut self) -> Result<i32, PluginError> {
        let abi = self.instance.get_typed_func::<(), i32>(&self.store, "spotirust_abi").map_err(|_| PluginError("export « spotirust_abi » absent".into()))?;
        abi.call(&mut self.store, ()).map_err(fail("spotirust_abi"))
    }

    fn describe(&mut self) -> Result<String, PluginError> {
        let describe = self.instance.get_typed_func::<(), i64>(&self.store, "spotirust_describe").map_err(|_| PluginError("export « spotirust_describe » absent".into()))?;
        self.refuel();
        let packed = describe.call(&mut self.store, ()).map_err(fail("spotirust_describe"))?;
        let (pointer, length) = ((packed >> 32) as u32 as usize, (packed & 0xffff_ffff) as u32 as usize);
        if length > DESCRIBE_LIMIT {
            return Err(PluginError("description des réglages trop longue".into()));
        }
        let bytes = self.memory.data(&self.store).get(pointer..pointer + length).ok_or_else(|| PluginError("description hors de la mémoire du plugin".into()))?;
        String::from_utf8(bytes.to_vec()).map_err(|_| PluginError("description des réglages illisible".into()))
    }

    fn prepare(&mut self, sample_rate: f32) -> Result<(), PluginError> {
        let prepare = self.instance.get_typed_func::<f32, ()>(&self.store, "spotirust_prepare").map_err(|_| PluginError("export « spotirust_prepare » absent".into()))?;
        self.refuel();
        prepare.call(&mut self.store, sample_rate).map_err(fail("spotirust_prepare"))
    }

    fn reset(&mut self) -> Result<(), PluginError> {
        let Ok(reset) = self.instance.get_typed_func::<(), ()>(&self.store, "spotirust_reset") else { return Ok(()) };
        self.refuel();
        reset.call(&mut self.store, ()).map_err(fail("spotirust_reset"))
    }

    fn set(&mut self, index: usize, value: f32) -> Result<(), PluginError> {
        self.set.call(&mut self.store, (index as i32, value)).map_err(fail("spotirust_set"))
    }

    fn process(&mut self, frames: &mut [[f32; 2]]) -> Result<(), PluginError> {
        let bytes = frames.len() * 8;
        let start = self.buffer;
        {
            let memory = self.memory.data_mut(&mut self.store);
            let target = memory.get_mut(start..start + bytes).ok_or_else(|| PluginError("tampon hors de la mémoire du plugin".into()))?;
            for (chunk, frame) in target.chunks_exact_mut(8).zip(frames.iter()) {
                chunk[..4].copy_from_slice(&frame[0].to_le_bytes());
                chunk[4..].copy_from_slice(&frame[1].to_le_bytes());
            }
        }
        self.refuel();
        self.process.call(&mut self.store, frames.len() as i32).map_err(fail("traitement"))?;
        let memory = self.memory.data(&self.store);
        let source = memory.get(start..start + bytes).ok_or_else(|| PluginError("tampon hors de la mémoire du plugin".into()))?;
        let sane = |bytes: &[u8]| {
            let sample = f32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]);
            if sample.is_finite() { sample.clamp(-SAMPLE_LIMIT, SAMPLE_LIMIT) } else { 0.0 }
        };
        for (chunk, frame) in source.chunks_exact(8).zip(frames.iter_mut()) {
            *frame = [sane(&chunk[..4]), sane(&chunk[4..])];
        }
        Ok(())
    }
}

/// Réglages d'un plugin actif, modifiables depuis l'interface pendant que le son passe.
pub struct PluginValues {
    values: Vec<AtomicU32>,
    outputs: Vec<AtomicU32>,
    generation: AtomicU64,
    reset: AtomicBool,
}

impl PluginValues {
    pub fn new(values: &[f32]) -> Arc<Self> {
        Self::with_outputs(values, 0)
    }

    pub fn with_outputs(values: &[f32], outputs: usize) -> Arc<Self> {
        Arc::new(Self {
            values: values.iter().map(|value| AtomicU32::new(value.to_bits())).collect(),
            outputs: (0..outputs.min(OUTPUT_LIMIT)).map(|_| AtomicU32::new(0)).collect(),
            generation: AtomicU64::new(1),
            reset: AtomicBool::new(false),
        })
    }

    /// Dernières valeurs publiées par l'effet.
    pub fn outputs(&self) -> Vec<f32> {
        self.outputs.iter().map(|slot| f32::from_bits(slot.load(Ordering::Relaxed))).collect()
    }

    pub fn set(&self, index: usize, value: f32) {
        if let Some(slot) = self.values.get(index) {
            slot.store(value.to_bits(), Ordering::Relaxed);
            self.generation.fetch_add(1, Ordering::Release);
        }
    }

    pub fn get(&self, index: usize) -> Option<f32> {
        self.values.get(index).map(|slot| f32::from_bits(slot.load(Ordering::Relaxed)))
    }

    /// Demande au plugin de vider ses mémoires au prochain bloc.
    pub fn request_reset(&self) {
        self.reset.store(true, Ordering::Release);
    }
}

/// Un plugin à placer dans la rangée, dans l'ordre de la liste.
#[derive(Clone)]
pub struct PluginSpec {
    pub id: String,
    pub effect: Arc<CompiledEffect>,
    pub values: Arc<PluginValues>,
}

pub(crate) struct Slot {
    id: String,
    running: Running,
    values: Arc<PluginValues>,
    seen: u64,
    applied: Vec<f32>,
}

impl Slot {
    fn build(spec: &PluginSpec, sample_rate: f32) -> Result<Self, PluginError> {
        let running = spec.effect.instantiate(sample_rate)?;
        Ok(Self { id: spec.id.clone(), running, values: Arc::clone(&spec.values), seen: 0, applied: vec![f32::NAN; spec.effect.param_count] })
    }

    fn sync(&mut self) -> Result<(), PluginError> {
        let generation = self.values.generation.load(Ordering::Acquire);
        if generation != self.seen {
            self.seen = generation;
            // Un seul plein pour tous les réglages : un plugin qui en déclare des milliers ne peut pas figer le son.
            self.running.refuel();
            for index in 0..self.applied.len() {
                let Some(value) = self.values.get(index) else { break };
                if value.to_bits() != self.applied[index].to_bits() {
                    self.applied[index] = value;
                    self.running.set(index, value)?;
                }
            }
        }
        if self.values.reset.swap(false, Ordering::AcqRel) {
            self.running.reset()?;
        }
        Ok(())
    }
}

/// État partagé entre l'interface et le fil audio pour la rangée de plugins.
#[derive(Default)]
pub(crate) struct PluginShared {
    specs: Mutex<Vec<PluginSpec>>,
    /// Rangée neuve, construite hors du fil audio, qu'il récupère au prochain bloc.
    incoming: Mutex<Option<Vec<Slot>>>,
    /// Rangée remplacée, rendue par le fil audio pour être libérée ailleurs.
    outgoing: Mutex<Vec<Vec<Slot>>>,
    failures: Mutex<Vec<(String, String)>>,
    has_plugins: AtomicBool,
}

pub(crate) fn build_slots(specs: &[PluginSpec], sample_rate: f32, failures: &Mutex<Vec<(String, String)>>) -> Vec<Slot> {
    specs
        .iter()
        .filter_map(|spec| match Slot::build(spec, sample_rate) {
            Ok(slot) => Some(slot),
            Err(error) => {
                crate::engine::lock(failures).push((spec.id.clone(), error.0));
                None
            }
        })
        .collect()
}

impl PluginShared {
    pub(crate) fn replace(&self, specs: Vec<PluginSpec>, sample_rate: f32) {
        let slots = build_slots(&specs, sample_rate, &self.failures);
        self.has_plugins.store(!specs.is_empty(), Ordering::Release);
        *crate::engine::lock(&self.specs) = specs;
        *crate::engine::lock(&self.incoming) = Some(slots);
        crate::engine::lock(&self.outgoing).clear();
    }

    pub(crate) fn slots_for(&self, sample_rate: f32) -> Vec<Slot> {
        let specs = crate::engine::lock(&self.specs).clone();
        build_slots(&specs, sample_rate, &self.failures)
    }

    pub(crate) fn take_failures(&self) -> Vec<(String, String)> {
        std::mem::take(&mut *crate::engine::lock(&self.failures))
    }
}

/// La rangée vue du fil audio : le son y passe par blocs, avec un retard fixe de [`PLUGIN_BLOCK`] trames.
pub(crate) struct Rack {
    slots: Vec<Slot>,
    input: [[f32; 2]; BLOCK_LIMIT],
    output: [[f32; 2]; BLOCK_LIMIT],
    fill: usize,
}

impl Rack {
    pub(crate) fn new(slots: Vec<Slot>) -> Self {
        Self { slots, input: [[0.0; 2]; BLOCK_LIMIT], output: [[0.0; 2]; BLOCK_LIMIT], fill: 0 }
    }

    pub(crate) fn latency_frames(&self) -> usize {
        if self.slots.is_empty() { 0 } else { PLUGIN_BLOCK }
    }

    /// Récupère une rangée neuve sans jamais attendre : si l'interface tient le verrou, ce sera au bloc suivant.
    pub(crate) fn adopt(&mut self, shared: &PluginShared) {
        let Ok(mut incoming) = shared.incoming.try_lock() else { return };
        let Some(slots) = incoming.take() else { return };
        drop(incoming);
        let old = std::mem::replace(&mut self.slots, slots);
        if self.slots.is_empty() {
            self.fill = 0;
        }
        if let Ok(mut outgoing) = shared.outgoing.try_lock() {
            outgoing.push(old);
        }
    }

    pub(crate) fn frame(&mut self, frame: [f32; 2], shared: &PluginShared) -> [f32; 2] {
        if self.slots.is_empty() {
            return frame;
        }
        let out = self.output[self.fill];
        self.input[self.fill] = frame;
        self.fill += 1;
        if self.fill == PLUGIN_BLOCK {
            self.fill = 0;
            self.output[..PLUGIN_BLOCK].copy_from_slice(&self.input[..PLUGIN_BLOCK]);
            self.run(shared);
        }
        out
    }

    fn run(&mut self, shared: &PluginShared) {
        let mut failed = None;
        for (index, slot) in self.slots.iter_mut().enumerate() {
            let result = slot.sync().and_then(|()| slot.running.process(&mut self.output[..PLUGIN_BLOCK]));
            if result.is_ok() {
                slot.running.read_outputs(&slot.values.outputs);
            }
            if let Err(error) = result {
                failed = Some((index, error));
                break;
            }
        }
        // Un plugin qui plante sort de la rangée ; le son continue sans lui.
        if let Some((index, error)) = failed {
            let slot = self.slots.remove(index);
            if let Ok(mut failures) = shared.failures.try_lock() {
                failures.push((slot.id.clone(), error.0));
            }
            if let Ok(mut outgoing) = shared.outgoing.try_lock() {
                outgoing.push(vec![slot]);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // Module minimal écrit à la main : renvoie le bloc multiplié par le réglage 0.
    const HALF: &str = r#"
    (module
      (memory (export "memory") 1)
      (global $gain (mut f32) (f32.const 1))
      (func (export "spotirust_abi") (result i32) i32.const 1)
      (data (i32.const 4096) "{\"abi\":1,\"params\":[{\"id\":\"g\",\"kind\":\"slider\"}]}")
      (func (export "spotirust_describe") (result i64) i64.const 17592186044463)
      (func (export "spotirust_buffer") (result i32) i32.const 0)
      (func (export "spotirust_prepare") (param f32))
      (func (export "spotirust_set") (param i32 f32) local.get 1 global.set $gain)
      (func (export "spotirust_process") (param $n i32) (local $i i32)
        (block $done (loop $next
          local.get $i local.get $n i32.const 2 i32.mul i32.ge_u br_if $done
          local.get $i i32.const 4 i32.mul
          local.get $i i32.const 4 i32.mul f32.load global.get $gain f32.mul
          f32.store
          local.get $i i32.const 1 i32.add local.set $i
          br $next)))
    )"#;

    #[test]
    fn a_plugin_scales_the_block() {
        let bytes = wat::parse_str(HALF).expect("module de test");
        let effect = Arc::new(CompiledEffect::compile(&bytes).expect("compilation"));
        assert_eq!(effect.param_count, 1);
        let values = PluginValues::new(&[0.5]);
        let shared = PluginShared::default();
        shared.replace(vec![PluginSpec { id: "half".into(), effect, values }], 48_000.0);
        let mut rack = Rack::new(Vec::new());
        rack.adopt(&shared);
        let mut heard = Vec::new();
        for _ in 0..PLUGIN_BLOCK * 2 {
            heard.push(rack.frame([1.0, -1.0], &shared));
        }
        assert_eq!(heard[PLUGIN_BLOCK], [0.5, -0.5]);
        assert!(shared.take_failures().is_empty());
    }

    #[test]
    fn outputs_reach_the_interface() {
        let json = r#"{"abi":1,"params":[{"id":"g","kind":"slider"}],"output_count":2}"#;
        let packed = (4096_i64 << 32) | json.len() as i64;
        let module = HALF
            .replace(r#"{\"abi\":1,\"params\":[{\"id\":\"g\",\"kind\":\"slider\"}]}"#, &json.replace('"', "\\\""))
            .replace("i64.const 17592186044463", &format!("i64.const {packed}"))
            .replace(
                "(func (export \"spotirust_prepare\")",
                "(func (export \"spotirust_outputs\") (result i32) i32.const 8192)\n      (func (export \"spotirust_prepare\")",
            )
            .replace("br $next)))", "br $next))\n        i32.const 8192 global.get $gain f32.store\n        i32.const 8196 local.get $n f32.convert_i32_u f32.store)");
        let effect = Arc::new(CompiledEffect::compile(&wat::parse_str(&module).expect("module de test")).expect("compilation"));
        assert_eq!(effect.output_count, 2);
        let values = PluginValues::with_outputs(&[0.75], effect.output_count);
        let shared = PluginShared::default();
        shared.replace(vec![PluginSpec { id: "sorties".into(), effect, values: Arc::clone(&values) }], 48_000.0);
        let mut rack = Rack::new(Vec::new());
        rack.adopt(&shared);
        for _ in 0..PLUGIN_BLOCK * 2 {
            rack.frame([0.1, 0.1], &shared);
        }
        assert_eq!(values.outputs(), vec![0.75, PLUGIN_BLOCK as f32]);
    }

    #[test]
    fn a_plugin_cannot_hoard_memory() {
        // 1 025 pages de 64 Ko : juste au-dessus du plafond, dès le départ puis en cours de route.
        let greedy = HALF.replace("(memory (export \"memory\") 1)", "(memory (export \"memory\") 1025)");
        assert!(CompiledEffect::compile(&wat::parse_str(&greedy).expect("module de test")).is_err());
        let growing = HALF.replace(
            "(func (export \"spotirust_prepare\") (param f32))",
            "(func (export \"spotirust_prepare\") (param f32) (if (i32.ne (memory.grow (i32.const 1024)) (i32.const -1)) (then unreachable)))",
        );
        assert!(CompiledEffect::compile(&wat::parse_str(&growing).expect("module de test")).is_ok());
    }

    #[test]
    fn a_wild_buffer_address_is_refused_without_a_crash() {
        let wild = HALF.replace("(func (export \"spotirust_buffer\") (result i32) i32.const 0)", "(func (export \"spotirust_buffer\") (result i32) i32.const -4)");
        let effect = Arc::new(CompiledEffect::compile(&wat::parse_str(&wild).expect("module de test")).expect("compilation"));
        let shared = PluginShared::default();
        shared.replace(vec![PluginSpec { id: "hors-piste".into(), effect, values: PluginValues::new(&[1.0]) }], 48_000.0);
        let mut rack = Rack::new(Vec::new());
        rack.adopt(&shared);
        for _ in 0..PLUGIN_BLOCK * 2 {
            rack.frame([0.25, 0.25], &shared);
        }
        assert_eq!(shared.take_failures().len(), 1);
    }

    #[test]
    fn an_endless_plugin_is_removed_and_the_sound_goes_on() {
        let endless = HALF.replace("(block $done (loop $next", "(loop $forever br $forever) (block $done (loop $next");
        let effect = Arc::new(CompiledEffect::compile(&wat::parse_str(&endless).expect("module de test")).expect("compilation"));
        let shared = PluginShared::default();
        shared.replace(vec![PluginSpec { id: "boucle".into(), effect, values: PluginValues::new(&[1.0]) }], 48_000.0);
        let mut rack = Rack::new(Vec::new());
        rack.adopt(&shared);
        let started = std::time::Instant::now();
        for _ in 0..PLUGIN_BLOCK * 3 {
            rack.frame([0.25, 0.25], &shared);
        }
        assert!(started.elapsed() < std::time::Duration::from_secs(2));
        assert_eq!(rack.frame([0.25, 0.25], &shared), [0.25, 0.25]);
        let failures = shared.take_failures();
        assert_eq!(failures.len(), 1);
        assert_eq!(failures[0].0, "boucle");
    }
}

#[cfg(test)]
mod bench {
    use super::*;

    /// `SPOTIRUST_PLUGIN=chemin.wasm cargo test --release plugin_cost -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn plugin_cost() {
        let Some(path) = std::env::var_os("SPOTIRUST_PLUGIN") else { return };
        let effect = Arc::new(CompiledEffect::compile(&std::fs::read(path).expect("lecture")).expect("compilation"));
        println!("{}", effect.description);
        let values = PluginValues::new(&vec![0.5; effect.param_count]);
        let shared = PluginShared::default();
        shared.replace(vec![PluginSpec { id: "bench".into(), effect, values }], 48_000.0);
        let mut rack = Rack::new(Vec::new());
        rack.adopt(&shared);
        let seconds = 10;
        let started = std::time::Instant::now();
        for index in 0..48_000 * seconds {
            let sample = (index as f32 * 0.01).sin() * 0.5;
            std::hint::black_box(rack.frame([sample, sample], &shared));
        }
        let elapsed = started.elapsed().as_secs_f64();
        println!("{seconds} s de son en {:.1} ms, soit {:.2} % d'un cœur", elapsed * 1000.0, elapsed / seconds as f64 * 100.0);
        assert!(shared.take_failures().is_empty());
    }
}
