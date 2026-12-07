const db = require('../services/database.service');
const { pool, poolpostgre, query } = db;
const lib = require('../configs/lib');
const trans = require('../controllers/controller-transaction');
const state = require('../services/chargingState').state;
function getObjectKey(obj, value) {
  return Object.keys(obj).find((key) => obj[key] === value);
}
module.exports = {

  handling_startTransaction: async function(transnumber, params) {
    // Jangan hidupkan kembali pesanan yang sudah selesai/dibatalkan.
    // StartTransaction bisa datang untuk pesanan yang sudah 'expired'/'cancel'/
    // 'finish' (mis. kendaraan masih terhubung atau status konektor telat),
    // dan tanpa penjaga ini statusnya dipaksa kembali ke 'charging' sehingga
    // pesanan yang sudah "kedaluwarsa" muncul lagi di Transaksi Aktif.
    try {
      const resStatus = await pool.query(
        `update t_transaction set status_transaksi='charging'
           where no_trans=$1 AND status_transaksi NOT IN ('expired','cancel','finish');`,
        [transnumber]
      );

      // Detail sesi (id_tag/start_timestamp/start_value) hanya ditulis bila
      // status benar-benar berhasil diubah jadi 'charging'. Bila transaksi
      // sudah terminal (rowCount 0), start_timestamp tidak ikut tertimpa.
      if (resStatus.rowCount === 0) return;

      await pool.query(
        `update t_transaction_detail set id_tag=$1,start_timestamp=$2,start_value=$3 where no_trans=$4`,
        [params.idTag, new Date(), params.meterStart, transnumber]
      );
    } catch (e) {
      console.error('[handling_startTransaction]', e);
    }
  },

  handling_manualTransaction: async function(params, chargeboxId) {
    const trans_id = Date.parse(new Date().toISOString());
    state.gtransid_manual[params.connectorId] = trans_id;
    let data = {
      trans_id: trans_id,
      chargebox_id: chargeboxId,
      connector_id: params.connectorId,
      id_tag: params.idTag,
      start_timestamp: new Date(),
      start_value: params.meterStart,
    };
    try {
      await query(
        `INSERT INTO t_transaction_manual (trans_id, chargebox_id, connector_id, id_tag, start_timestamp, start_value)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [data.trans_id, data.chargebox_id, data.connector_id, data.id_tag, data.start_timestamp, data.start_value]
      );
    } catch (e) {
      console.error('[handling_manualTransaction]', e);
    }
  },

  handling_Heartbeat: function(a, b) {
    let sql = `update t_chargebox set last_ping=$1 where chargebox_id=$2;`;
    pool.query(sql, [b, a]).catch(e => console.error(e));
  },

  handling_log: async function(log) {
    try {
      await query(`INSERT INTO t_log_ebike (log) VALUES ($1)`, [log]);
    } catch (e) {
      console.error('[handling_log]', e);
    }
  },

  handling_stopTransaction: async function(params, transnumber, id_user, token, chargeboxId, trans_id) {
    const key = getObjectKey(state.gtrans_id2[chargeboxId], trans_id);

    let lama_durasi = state.glama_durasi[transnumber];

    try {
      // Energi terpakai WAJIB ditulis di sini. Sebelumnya kolom ini tidak
      // pernah di-update, sehingga trans.refund() selalu menghitung
      // sisa = (jml_order - 0) / jml_order = 100% dan mengembalikan seluruh
      // tagihan walau kendaraan sudah menerima energi. Sumber angkanya sama
      // dengan yang dipakai layar progres: meterStop - meterStart (Wh).
      const awalKwh = Number(state.gawal_kwh[transnumber] ?? 0);
      const akhirKwh = Number(params.meterStop ?? 0);
      const terpakaiWh = Math.max(0, Math.round(akhirKwh - awalKwh));

      let sqlstatus = `update t_transaction set status_transaksi='finish',durasi_terpakai=$1,jml_kwh_terpakai=$2 where no_trans=$3;`;
      await pool.query(sqlstatus, [lama_durasi, terpakaiWh, transnumber]).catch(e => console.error(e));

      // Hapus baris sesi aktif dari tabel `charging`. Tanpa ini, getcharging
      // terus mengembalikan baris basi meski status transaksi sudah 'finish',
      // sehingga aplikasi memulihkan "Sesi Charging" fiktif dengan durasi
      // = now() - tanggal dari sesi yang sudah lama selesai.
      await poolpostgre.query(
        `DELETE FROM charging WHERE no_trans = $1`,
        [transnumber]
      ).catch(e => console.error(e));

      let sqldetail = `update t_transaction_detail set stop_timestamp=$1, stop_value=$2,stop_reason=$3 where no_trans=$4;`;
      const resDetail = await pool.query(sqldetail, [new Date(), params.meterStop, params.reason, transnumber]);

      // Detail bisa tidak ada bila sesi ini dimulai sebelum trigger
      // t_transaction_detail diperbaiki. Tanpa baris detail, refund() tetap
      // bisa jalan karena membaca t_transaction; yang hilang hanya timestamp.
      if (resDetail.rowCount === 0) {
        let sqlmanual = "";
        if (params.idTag != "") {
          sqlmanual = `update t_transaction_manual set stop_timestamp=$1, stop_value=$2,stop_reason=$3,status='stop' where id_tag=$4 and status='charging';`;
          await pool.query(sqlmanual, [new Date(), params.meterStop, params.reason, params.idTag]).catch(e => console.error(e));
        }
        else {
          sqlmanual = `update t_transaction_manual set stop_timestamp=$1, stop_value=$2,stop_reason=$3,status='stop' where chargebox_id=$4 and id_tag='' and status='charging';`;
          await pool.query(sqlmanual, [new Date(), params.meterStop, params.reason, chargeboxId]).catch(e => console.error(e));
        }
      }
      {
        // ------------------------------------------------------------------
        // Debit saldo sesuai PEMAKAIAN (keputusan 2026-11-17).
        //
        // Sebelumnya: grand_total didebit penuh saat pembayaran, lalu sisa
        // dikembalikan lewat refund(). Sekarang saldo TIDAK didebit saat
        // bayar, jadi yang dilakukan di sini adalah mendebit biaya sebenarnya.
        //
        // Biaya = (terpakai / order) * grand_total, dibulatkan.
        // Idempoten per (no_trans, 'debit_beli') -> StopTransaction ganda aman.
        // ------------------------------------------------------------------
        const row = await query(
          `SELECT id_user, tipe_charging, grand_total, id_carabayar,
                  jml_kwh_order, jml_kwh_terpakai,
                  jml_durasi_order, durasi_terpakai, ttl_refund
             FROM t_transaction WHERE no_trans = $1`,
          [transnumber]
        );
        const t = row[0];

        if (t) {
          const grandTotal = Number(t.grand_total || 0);
          const orderVal = t.tipe_charging === 'kwh'
            ? Number(t.jml_kwh_order || 0)
            : Number(t.jml_durasi_order || 0);
          const pakaiVal = t.tipe_charging === 'kwh'
            ? Number(t.jml_kwh_terpakai || 0)
            : Number(t.durasi_terpakai || 0);

          // Rasio pemakaian, dibatasi 0..1 agar pembulatan meter tidak
          // menagih melebihi tagihan awal.
          const rasio = orderVal > 0
            ? Math.min(1, Math.max(0, pakaiVal / orderVal))
            : 1;
          const biaya = Math.round(grandTotal * rasio);

          // Transaksi lama: sudah didebit di muka saat pembayaran (ada baris
          // 'transaksi'/'debit_beli' dengan nominal penuh). Untuk itu dipakai
          // refund selisih, bukan debit baru — kalau tidak, saldo terpotong
          // dua kali.
          const sudahDidebit = await query(
            `SELECT jumlah FROM t_histori_saldo
              WHERE no_trans = $1::bigint AND jenis IN ('transaksi','debit_beli')
              ORDER BY id ASC LIMIT 1`,
            [transnumber]
          );

          // Cek metode pembayaran untuk menentukan alur penyelesaian
          const idCarabayar = Number(t.id_carabayar || 2);
          const saldoService = require('../services/saldo.service');

          if (idCarabayar === 1) {
            // Alur QRIS: Uang sudah masuk ke merchant. Jika ada sisa, refund ke saldo aplikasi.
            const selisih = grandTotal - biaya;
            if (selisih > 0) {
              try {
                const hasilRefund = await saldoService.kredit({
                  idUser: t.id_user,
                  noTrans: transnumber,
                  jenis: saldoService.JENIS.KREDIT_REFUND_QRIS,
                  jumlah: selisih,
                  keterangan: `Refund sisa QRIS no_trans=${transnumber}`
                });
                console.log(`[stop] QRIS refund no_trans=${transnumber} Rp${selisih} ->`, JSON.stringify(hasilRefund));
              } catch (e) {
                console.error(`[stop] QRIS refund error no_trans=${transnumber}:`, e.message);
              }
            } else {
              console.log(`[stop] QRIS no_trans=${transnumber} pemakaian penuh, tidak ada refund`);
            }
          } else {
            // Alur Saldo (id_carabayar === 2): SELALU panggil releaseHold.
            // Dulu hanya dipanggil saat biaya>0, sehingga ketika biaya=0
            // (power trip / connector dicabut sebelum energi tersalurkan) hold
            // pengguna nyangkut dan saldo tidak pernah kembali.
            try {
              const hasil = await saldoService.releaseHold({
                idUser: t.id_user,
                noTrans: transnumber,
                dipakai: biaya,
              });
              console.log(`[stop] releaseHold no_trans=${transnumber} Rp${biaya} ->`, JSON.stringify(hasil));
            } catch (e) {
              console.error(`[stop] releaseHold error no_trans=${transnumber}:`, e.message);
            }
          }
        }

        state.gtrans_id[key] = null;
        state.gtrans_id2[chargeboxId][key] = null;

        var isiberita = `Charging ${transnumber} selesai!`;
        let sqlpostgre = `INSERT INTO berita( id_user,no_trans,jenis_berita,judul,isi) values($1,$2,$3,$4,$5);`;
        await poolpostgre.query(sqlpostgre, [id_user, transnumber, 'finishcharging', 'Charging Selesai', isiberita]).catch(e => console.error(e));
        lib.kirimnotifselesai(token, transnumber, id_user);
      }
    } catch (e) {
      console.error('[handling_stopTransaction]', e);
    }

    state.gtrans_id[transnumber] = null;
    state.gtrans_id2[chargeboxId][key] = null;
  },

  handling_statusNotification: async function(params, chargeboxId) {
    let data = {
      chargebox_id: chargeboxId,
      connector_id: params.connectorId,
      error_code: params.errorCode,
      status: params.status,
      waktu: new Date(),
      info: params.info,
    };
    try {
      await query(
        `INSERT INTO t_connector_status (chargebox_id, connector_id, error_code, status, waktu, info)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [data.chargebox_id, data.connector_id, data.error_code, data.status, data.waktu, data.info]
      );
    } catch (e) {
      console.error('[handling_statusNotification]', e);
    }

    let sqlpostgre = `INSERT INTO konektor (chargebox_id,connector_id,status,waktu) VALUES ($1,$2,$3,$4) ON CONFLICT (chargebox_id,connector_id) DO UPDATE
        SET status = $5,waktu=$6;`;
    await poolpostgre.query(sqlpostgre, [chargeboxId, params.connectorId, params.status, new Date(), params.status, new Date()]).catch(e => console.error(e));

    // khusus manual
    if ((params.status == "Finishing") && (state.stopreason != "") && (state.gtrans_id2[chargeboxId][params.connectorId] == null)) {
      let sql = `update t_transaction_manual set stop_timestamp=$1, stop_value=$2,stop_reason=$3,status='stop' where trans_id=$4;`;
      try {
        await pool.query(sql, [new Date(), state.stopvalue, state.stopreason, state.gtransid_manual[params.connectorId]]);
        state.stopwaktu = params.timestamp;
        state.stopvalue = params.meterStop;
        state.stopreason = params.reason;
      } catch (e) {
        console.error(e);
      }
    }

    if (params.status == "Charging" && (state.gtrans_id2[chargeboxId][params.connectorId] != null)) {
      const cli = state.allClients.get(chargeboxId);
      var trans_id = state.gtrans_id2[chargeboxId][params.connectorId];

      if (state.gjenis_charging[trans_id] == "duration") {
        console.log(`gjenis_charging ${state.gjenis_charging[trans_id]} `);
        console.log(`Start transaction ${chargeboxId} `);
        let setiap = 2000;
        var lama = 2000;
        state.glama_durasi[trans_id] = 0;
        var connector_id = params.connectorId;

        const interval = setInterval(() => {
          lama += setiap;
          simpanpostgre(state.gtrans_id[trans_id].toString(), lama, "duration");
          state.glama_durasi[trans_id] = lama;
        }, setiap);

        state.ginterval[trans_id] = interval;
        const interval2 = setTimeout(async () => {
          try {
            let sql2 = `select status from t_connector_status where chargebox_id=$1 and connector_id=$2 order by id desc limit 1;`;
            const results = await query(sql2, [chargeboxId, connector_id]);
            if (results.length === 0) return;
            let statusnya = results[0].status;
            if (statusnya == "Charging") {
              console.log(`Stopping transaction due to timeout`);
              const responsestop = await cli.call('RemoteStopTransaction', {
                transactionId: trans_id
              });
              clearInterval(interval);
            }
          } catch (e) {
            console.error(e);
          }
        }, state.gjumlah_durasi[trans_id]);
        state.ginterval2[trans_id] = interval2;
      }
    }
  },

  handling_MeterValues: function(params, chargebox_id) {
    const connectorId = params.connectorId;
    const meterValues = params.meterValue;
    const sampledValues = meterValues[0].sampledValue;
    let akhirwH = 0;
    let penggunaan = 0;
    const client = state.allClients.get(chargebox_id);
    var trans_id = state.gtrans_id2[chargebox_id]?.[connectorId];
    if (!trans_id) {
      console.log(`[MeterValues] No active transaction for ${chargebox_id} connector ${connectorId}, skipping.`);
      return;
    }
    var suhu = 0;
    var ampere = 0;
    var volt = 0;
    var baterai = 0;
    var power = 0;

    if (state.gjenis_charging[trans_id] == "kwh") {
      jumlahkwh = state.gjumlah_kwh[trans_id];

      sampledValues?.forEach((value) => {
        switch (value.measurand) {
          case "Energy.Active.Import.Register":
            akhirwH = value.value;
            console.log(`akhirwH ${akhirwH}`);
            penggunaan = akhirwH - state.gawal_kwh[trans_id];
            console.log(`penggunaan ${penggunaan}`);
            console.log(`jumlahkwh ${jumlahkwh}`);
            penggunaan = Math.round(penggunaan);
            break;
          case "Temperature":
            suhu = value.value;
            break;
          case "Current.Import":
            if (value.phase == "L1") ampere = value.value;
            break;
          case "Voltage":
            if (value.phase == "L1-N") volt = value.value;
            break;
          case "SoC":
            baterai = value.value;
            break;
          case "Power.Active.Import":
            power = value.value;
            break;
        }
      });
      simpanpostgrekwh(state.gtrans_id[trans_id].toString(), penggunaan, ampere, volt, baterai, suhu, power);

      if (penggunaan >= jumlahkwh) {
        const responsestop = client.call('RemoteStopTransaction', {
          transactionId: state.gtrans_id[trans_id]
        });
      }
    }
    else if (state.gjenis_charging[trans_id] == "duration") {
      let jumlahdurasi = state.gjumlah_durasi[trans_id];

      sampledValues?.forEach((value) => {
        switch (value.measurand) {
          case "Energy.Active.Import.Register":
            akhirwH = value.value;
            penggunaan = akhirwH - state.gawal_kwh[trans_id];
            break;
          case "Temperature":
            suhu = value.value;
            break;
          case "Current.Import":
            if (value.phase == "L1") ampere = value.value;
            break;
          case "Voltage":
            if (value.phase == "L1-N") volt = value.value;
            break;
          case "SoC":
            baterai = value.value;
            break;
          case "Power.Active.Import":
            power = value.value;
            break;
        }
      });
      simpanpostgreduration(state.gtrans_id[trans_id].toString(), penggunaan, ampere, volt, baterai, suhu, power);
    }
  },

};


function simpanpostgre(transnumber, penggunan, jenischarging) {
  if (jenischarging == "kwh") {
    let sql = `update charging set penggunaan=$1,masuk_kwh=$1 where no_trans=$2;`;
    poolpostgre.query(sql, [penggunan, transnumber]).catch(e => console.error(e));
  }
  else {
    let sql = `update charging set penggunaan=$1 where no_trans=$2;`;
    poolpostgre.query(sql, [penggunan, transnumber]).catch(e => console.error(e));
  }
}

function simpanpostgrekwh(transnumber, penggunaan, ampere, volt, baterai, suhu, power) {
  let sql = `update charging set penggunaan=$1,masuk_kwh=$1,ampere=$2,volt=$3,baterai=$4,suhu=$5,power=$6 where no_trans=$7;`;
  poolpostgre.query(sql, [penggunaan, ampere, volt, baterai, suhu, power, transnumber]).catch(e => console.error(e));
}

function simpanpostgreduration(transnumber, penggunaan, ampere, volt, baterai, suhu, power) {
  let sql = `update charging set masuk_kwh=$1,ampere=$2,volt=$3,baterai=$4,suhu=$5,power=$6 where no_trans=$7;`;
  poolpostgre.query(sql, [penggunaan, ampere, volt, baterai, suhu, power, transnumber]).catch(e => console.error(e));
}
