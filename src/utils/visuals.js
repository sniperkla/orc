const CURRENCY_FORMATTER = new Intl.NumberFormat('th-TH');
const CHART_COLORS = [
    '#0F766E',
    '#2563EB',
    '#F59E0B',
    '#EF4444',
    '#8B5CF6',
    '#EC4899',
    '#14B8A6',
    '#84CC16'
];
const CHART_BORDER_COLOR = '#FFF8F1';
const MAX_VISIBLE_SEGMENTS = 6;

function normalizeChartData(data) {
    const rows = (data || [])
        .filter((item) => item && Number(item.total) > 0)
        .sort((a, b) => b.total - a.total);

    if (rows.length <= MAX_VISIBLE_SEGMENTS) return rows;

    const visibleRows = rows.slice(0, MAX_VISIBLE_SEGMENTS - 1);
    const remainingTotal = rows
        .slice(MAX_VISIBLE_SEGMENTS - 1)
        .reduce((sum, item) => sum + Number(item.total || 0), 0);

    return [
        ...visibleRows,
        { tag: 'อื่นๆ', total: remainingTotal }
    ];
}

function buildLegendLabels(rows, total) {
    return rows.map((item) => {
        const percent = total > 0 ? Math.round((item.total / total) * 100) : 0;
        const formattedTotal = CURRENCY_FORMATTER.format(item.total);
        return `${item.tag} ${formattedTotal}บ. (${percent}%)`;
    });
}

/**
 * Generates a QuickChart.io URL for a spending breakdown.
 */
async function generateSpendChartUrl(data, title = 'Spending Breakdown') {
    const normalizedData = normalizeChartData(data);
    if (normalizedData.length === 0) return null;

    const total = normalizedData.reduce((sum, item) => sum + Number(item.total || 0), 0);
    const labels = buildLegendLabels(normalizedData, total);
    const values = normalizedData.map(item => item.total);

    const chartConfig = {
        type: 'doughnut',
        data: {
            labels: labels,
            datasets: [{
                data: values,
                backgroundColor: CHART_COLORS.slice(0, normalizedData.length),
                borderColor: CHART_BORDER_COLOR,
                borderWidth: 4,
                borderRadius: 10,
                hoverOffset: 8,
                spacing: 3
            }]
        },
        options: {
            cutout: '64%',
            layout: {
                padding: {
                    top: 18,
                    right: 18,
                    bottom: 18,
                    left: 18
                }
            },
            plugins: {
                title: {
                    display: true,
                    text: title,
                    color: '#0F172A',
                    align: 'start',
                    font: {
                        size: 20,
                        weight: 'bold',
                        family: 'Sarabun, Noto Sans Thai, sans-serif'
                    },
                    padding: {
                        bottom: 4
                    }
                },
                subtitle: {
                    display: true,
                    text: `สัดส่วน ${normalizedData.length} หมวดหมู่`,
                    color: '#64748B',
                    align: 'start',
                    font: {
                        size: 12,
                        family: 'Sarabun, Noto Sans Thai, sans-serif'
                    },
                    padding: {
                        bottom: 14
                    }
                },
                legend: {
                    position: 'right',
                    align: 'center',
                    labels: {
                        color: '#334155',
                        usePointStyle: true,
                        pointStyle: 'circle',
                        boxWidth: 10,
                        padding: 18,
                        font: {
                            size: 12,
                            weight: '600',
                            family: 'Sarabun, Noto Sans Thai, sans-serif'
                        }
                    }
                },
                datalabels: {
                    display: false
                },
                doughnutlabel: {
                    labels: [
                        {
                            text: 'ยอดรวม',
                            color: '#64748B',
                            font: {
                                size: 14,
                                weight: '600',
                                family: 'Sarabun, Noto Sans Thai, sans-serif'
                            }
                        },
                        {
                            text: `${CURRENCY_FORMATTER.format(total)} บาท`,
                            color: '#0F172A',
                            font: {
                                size: 24,
                                weight: 'bold',
                                family: 'Sarabun, Noto Sans Thai, sans-serif'
                            }
                        },
                        {
                            text: `${normalizedData.length} หมวดหมู่`,
                            color: '#94A3B8',
                            font: {
                                size: 12,
                                family: 'Sarabun, Noto Sans Thai, sans-serif'
                            }
                        }
                    ]
                }
            }
        }
    };
    try {
        const response = await require('axios').post('https://quickchart.io/chart', {
            chart: chartConfig,
            backgroundColor: '#FFF8F1',
            width: 720,
            height: 460,
            format: 'png',
            version: '2.9.4'
        }, {
            responseType: 'arraybuffer'
        });
        return Buffer.from(response.data);
    } catch (error) {
        console.error('[Visuals] QuickChart generation failed:', error.message);
        return null;
    }
}

module.exports = { generateSpendChartBuffer: generateSpendChartUrl };
